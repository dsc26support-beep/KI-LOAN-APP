/*
 * One unfinished application per person, kept on this device so a dropped connection does not lose it.
 *  - only the chosen loan type and amount are stored: no name, phone, documents or balances
 *  - encrypted with AES-GCM; the key is created on the device, cannot be exported, and is deleted on sign-out
 *  - readable only under the user id that wrote it, and dropped after 24 hours
 * It is a convenience, not a security boundary: someone who controls the unlocked browser profile could still use the key.
 * If the browser cannot do any of this, nothing is stored.
 */
const TTL_MS = 24 * 3600 * 1000;

const open = () =>
  new Promise((ok, no) => {
    const r = indexedDB.open("loan-drafts", 1);
    r.onupgradeneeded = () => {
      r.result.createObjectStore("keys");
      r.result.createObjectStore("drafts");
    };
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(r.error);
  });
async function tx(store, mode, fn) {
  const db = await open();
  try {
    return await new Promise((ok, no) => {
      const t = db.transaction(store, mode);
      const req = fn(t.objectStore(store));
      t.oncomplete = () => ok(req?.result);
      t.onerror = t.onabort = () => no(t.error);
    });
  } finally {
    db.close();
  }
}
const aad = (user) => new TextEncoder().encode(`draft|${user}`);

export async function saveDraft(user, draft) {
  try {
    let key = await tx("keys", "readonly", (s) => s.get(user));
    if (!key) {
      key = await crypto.subtle.generateKey(
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt"],
      );
      await tx("keys", "readwrite", (s) => s.put(key, user));
    }
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: aad(user) },
      key,
      new TextEncoder().encode(
        JSON.stringify({
          id: draft.id,
          productVersionId: draft.productVersionId,
          amount: String(draft.amount ?? "").slice(0, 16),
        }),
      ),
    );
    await tx("drafts", "readwrite", (s) =>
      s.put({ iv, data, savedAt: Date.now() }, user),
    );
    return true;
  } catch {
    return false;
  }
}

export async function loadDraft(user) {
  try {
    const row = await tx("drafts", "readonly", (s) => s.get(user));
    const key = await tx("keys", "readonly", (s) => s.get(user));
    if (!row || !key) return null;
    if (Date.now() - row.savedAt > TTL_MS) {
      await purgeDrafts();
      return null;
    }
    const raw = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: row.iv, additionalData: aad(user) },
      key,
      row.data,
    );
    return {
      ...JSON.parse(new TextDecoder().decode(raw)),
      savedAt: row.savedAt,
    };
  } catch {
    return null;
  }
}

/** Sign-out, expiry and "discard" all remove the drafts AND the keys. */
export async function purgeDrafts() {
  try {
    await tx("drafts", "readwrite", (s) => s.clear());
    await tx("keys", "readwrite", (s) => s.clear());
  } catch {
    /* nothing was stored */
  }
}
