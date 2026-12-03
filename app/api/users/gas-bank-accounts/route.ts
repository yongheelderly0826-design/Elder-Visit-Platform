import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import { requireCapability } from "@/lib/api/authorization";
import { gasClient } from "@/lib/gas-client";

function text(value: unknown) {
  return String(value ?? "").trim();
}

function normId(value: unknown) {
  return text(value)
    .toUpperCase()
    .replace(/[\s\-]/g, "");
}

/** Sheets 常把長帳號／銀行代碼讀成 number；一律轉純數字字串。 */
function accountText(value: unknown) {
  if (value == null || value === "") return "";
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(Math.trunc(value));
  }
  return text(value).replace(/\s/g, "");
}

function bankCodeText(value: unknown) {
  const raw = accountText(value);
  if (!raw) return "";
  if (/^\d+$/.test(raw) && raw.length < 3) return raw.padStart(3, "0");
  return raw;
}

export type GasBankAccountRow = {
  visitor_id: string;
  name: string;
  national_id: string;
  email: string;
  bank_account: string;
  bank_name: string;
  bank_code: string;
  bank_account_name: string;
  using_others_account: string;
  address_type: string;
  address: string;
  /** visitor_master | passbook_confirmed | passbook_pending */
  account_source: string;
  passbook_status: string;
};

function upsertAccount(
  maps: {
    byNationalId: Record<string, GasBankAccountRow>;
    byVisitorId: Record<string, GasBankAccountRow>;
    byEmail: Record<string, GasBankAccountRow>;
    accounts: GasBankAccountRow[];
  },
  item: GasBankAccountRow,
  preferExisting: boolean,
) {
  if (!item.bank_account) return;

  const existing =
    (item.visitor_id && maps.byVisitorId[item.visitor_id]) ||
    (item.national_id && maps.byNationalId[item.national_id]) ||
    (item.email && maps.byEmail[item.email]) ||
    null;

  if (existing && preferExisting) return;

  if (existing) {
    Object.assign(existing, {
      ...item,
      visitor_id: item.visitor_id || existing.visitor_id,
      name: item.name || existing.name,
      national_id: item.national_id || existing.national_id,
      email: item.email || existing.email,
    });
    return;
  }

  maps.accounts.push(item);
  if (item.visitor_id) maps.byVisitorId[item.visitor_id] = item;
  if (item.national_id) maps.byNationalId[item.national_id] = item;
  if (item.email) maps.byEmail[item.email] = item;
}

/**
 * 匯出名冊用：合併 GAS 訪查員主檔完整匯款帳號＋存摺補件佇列帳號。
 */
export async function GET(request: NextRequest) {
  const forbidden = requireCapability(request, "users.manage");
  if (forbidden) return forbidden;

  try {
    const [visitorRows, passbookRows] = await Promise.all([
      ((await gasClient.visitors.list()) as Record<string, unknown>[]) ?? [],
      gasClient.passbook.list().catch(() => [] as Record<string, unknown>[]),
    ]);

    const maps = {
      accounts: [] as GasBankAccountRow[],
      byNationalId: {} as Record<string, GasBankAccountRow>,
      byVisitorId: {} as Record<string, GasBankAccountRow>,
      byEmail: {} as Record<string, GasBankAccountRow>,
    };

    for (const row of visitorRows) {
      const bankAccount = accountText(row.bank_account);
      if (!bankAccount) continue;
      upsertAccount(
        maps,
        {
          visitor_id: text(row.visitor_id),
          name: text(row.name || row.full_name),
          national_id: normId(row.id_number),
          email: text(row.email).toLowerCase(),
          bank_account: bankAccount,
          bank_name: text(row.bank_name),
          bank_code: bankCodeText(row.bank_code),
          bank_account_name: text(row.bank_account_name),
          using_others_account: text(row.using_others_account),
          address_type: text(row.address_type),
          address: text(row.address),
          account_source: "visitor_master",
          passbook_status: "",
        },
        false,
      );
    }

    // 存摺補件：主檔尚無帳號時補上；已確認優先於待審；同狀態取較新一筆
    const sortedPassbooks = [...(passbookRows ?? [])].sort((a, b) => {
      const aConfirmed = text(a.status) === "已確認" ? 1 : 0;
      const bConfirmed = text(b.status) === "已確認" ? 1 : 0;
      if (aConfirmed !== bConfirmed) return bConfirmed - aConfirmed;
      return text(b.submitted_at).localeCompare(text(a.submitted_at));
    });

    for (const row of sortedPassbooks) {
      const bankAccount = accountText(row.account_number ?? row.bank_account);
      if (!bankAccount) continue;
      const status = text(row.status);
      const source =
        status === "已確認" ? "passbook_confirmed" : "passbook_pending";
      // 主檔已有完整帳號則不覆蓋
      upsertAccount(
        maps,
        {
          visitor_id: text(row.visitor_id),
          name: text(row.name_snapshot || row.name),
          national_id: normId(row.id_number),
          email: text(row.email).toLowerCase(),
          bank_account: bankAccount,
          bank_name: text(row.bank_name),
          bank_code: bankCodeText(row.bank_code),
          bank_account_name: text(row.account_name || row.bank_account_name),
          using_others_account: text(row.using_others_account),
          address_type: text(row.address_type),
          address: text(row.address),
          account_source: source,
          passbook_status: status,
        },
        true,
      );
    }

    return NextResponse.json({
      data: {
        count: maps.accounts.length,
        accounts: maps.accounts,
        byNationalId: maps.byNationalId,
        byVisitorId: maps.byVisitorId,
        byEmail: maps.byEmail,
      },
    });
  } catch (cause) {
    return NextResponse.json(
      {
        error: {
          code: "GAS_BANK_ACCOUNTS_FAILED",
          message: cause instanceof Error ? cause.message : "無法讀取訪查員匯款帳號。",
        },
      },
      { status: 502 },
    );
  }
}
