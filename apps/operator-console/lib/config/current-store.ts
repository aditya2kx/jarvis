import "server-only";
import { cookies } from "next/headers";
import { allowedScope, allowedStore } from "@/lib/access/policy";
import { getAccess } from "@/lib/access/server";
import { DEFAULT_STORE_ID, parseScope, parseStore, STORE_COOKIE, type StoreId, type StoreScope } from "./stores";

/**
 * The store this request is for: the `oc_store` cookie set by the top-bar store
 * switcher, else the default store. Outside a request (scripts, tests) there is
 * no cookie jar, which also means the default store. Someone limited to a store always
 * gets that one, whatever the cookie says: every read and write goes through here.
 */
export async function currentStore(): Promise<StoreId> {
  let wanted: StoreId;
  try {
    wanted = parseStore((await cookies()).get(STORE_COOKIE)?.value);
  } catch {
    return DEFAULT_STORE_ID;
  }
  return allowedStore((await getAccess()).grant, wanted);
}

/** The switcher's selection, which may be a region (Texas) rather than one store. */
export async function currentScope(): Promise<StoreScope> {
  let wanted: StoreScope;
  try {
    wanted = parseScope((await cookies()).get(STORE_COOKIE)?.value);
  } catch {
    return DEFAULT_STORE_ID;
  }
  return allowedScope((await getAccess()).grant, wanted);
}
