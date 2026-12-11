// 暗号の契約 v1 で、別の実装（Python）が作った暗号文を、ブラウザのコード（crypto.mjs）で開く。
// 使い方: node tests/compat_vectors.mjs <vectors.json>。開いた結果を JSON で出力する。
import { readFileSync } from "node:fs";
import { b64urlToBytes, bytesToB64url } from "../app/static/js/watashi/bytes.mjs";
import {
  decryptBundle, decryptDocument, decryptOwnerCopy, decryptQrOwnerSecret, unwrapStorageKey,
} from "../app/static/js/watashi/crypto.mjs";

const v = JSON.parse(readFileSync(process.argv[2], "utf-8"));
const bytes = (value) => b64urlToBytes(value);
const text = (value) => new TextDecoder().decode(value);

const storageKey = await unwrapStorageKey({
  prfOutput: bytes(v.prf), kdfSalt: bytes(v.kdf_salt), wrappedKey: bytes(v.wrap.ciphertext), nonce: bytes(v.wrap.nonce),
  userHandleB64: v.user_handle, credentialIdB64: v.credential_id, dataKeyId: v.data_key_id,
});
const document = await decryptDocument({
  storageKey, dataKeyId: v.data_key_id, userId: v.user_id, revision: 3, schema: 1,
  nonce: bytes(v.document.nonce), ciphertext: bytes(v.document.ciphertext),
});
const bundle = await decryptBundle({
  storageKey, dataKeyId: v.data_key_id, revision: 2, nonce: bytes(v.bundle.nonce), ciphertext: bytes(v.bundle.ciphertext),
});
const ownerCopy = await decryptOwnerCopy({
  storageKey, dataKeyId: v.data_key_id, shareId: v.share_id, version: 4,
  nonce: bytes(v.owner_copy.nonce), ciphertext: bytes(v.owner_copy.ciphertext),
});
const qrSecret = await decryptQrOwnerSecret({
  storageKey, dataKeyId: v.data_key_id, shareId: v.qr_id, nonce: bytes(v.qr_secret.nonce), ciphertext: bytes(v.qr_secret.ciphertext),
});
process.stdout.write(JSON.stringify({
  storage_key: bytesToB64url(storageKey), document: text(document), bundle: text(bundle),
  owner_copy: text(ownerCopy), qr_secret: text(qrSecret),
}));
