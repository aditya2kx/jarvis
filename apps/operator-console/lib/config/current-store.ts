import "server-only";
import { cookies } from "next/headers";
import { DEFAULT_STORE_ID, parseScope, parseStore, STORE_COOKIE, type StoreId, type StoreScope } from "./stores";

/**
 * The store this request is for: the `oc_store` cookie set by the top-bar store
 * switcher, else the default store. Outside a request (scripts, tests) there is
 * no cookie jar, which also means the default store.
 */
export async function currentStore(): Promise<StoreId> {
  try {
    return parseStore((await cookies()).get(STORE_COOKIE)?.value);
  } catch {
    return DEFAULT_STORE_ID;
  }
}

/** The switcher's selection, which may be a region (Texas) rather than one store. */
export async function currentScope(): Promise<StoreScope> {
  try {
    return parseScope((await cookies()).get(STORE_COOKIE)?.value);
  } catch {
    return DEFAULT_STORE_ID;
  }
}
