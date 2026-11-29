/**
 * The file vault (`vault.enc.json`, middleware/src/secrets/fileVault.ts): one
 * AES-256-GCM blob, random 12-byte IV, no AAD, over
 * `{"agents": {<namespace>: {<key>: <value>}}}`. Decrypt, rename namespaces
 * and keys, encrypt again with the same key. Values are never printed.
 */
import crypto from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';

export const VAULT_FILE = 'vault.enc.json';
export const DEV_VAULT_KEY_FILE = '.dev-vault.key';

/** The master key as the kernel resolves it: VAULT_KEY (base64, 32 bytes),
 *  else the dev key file in the data dir. Never generates one. */
export function resolveVaultKey(env, dataDir) {
  const raw = env['VAULT_KEY'];
  if (raw && raw.length > 0) {
    const key = Buffer.from(raw, 'base64');
    if (key.length !== 32) throw new Error('VAULT_KEY must decode to 32 bytes (base64)');
    return { key, source: 'VAULT_KEY' };
  }
  const devFile = path.join(dataDir, DEV_VAULT_KEY_FILE);
  if (existsSync(devFile)) {
    const key = Buffer.from(readFileSync(devFile, 'utf8').trim(), 'base64');
    if (key.length !== 32) throw new Error(`${devFile} does not contain a valid 32-byte key`);
    return { key, source: devFile };
  }
  return undefined;
}

export function decryptVault(text, key) {
  const file = JSON.parse(text);
  if (file.version !== 1) throw new Error(`unknown vault file version: ${String(file.version)}`);
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(file.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(file.tag, 'base64'));
    const plain = Buffer.concat([decipher.update(Buffer.from(file.ciphertext, 'base64')), decipher.final()]);
    const payload = JSON.parse(plain.toString('utf8'));
    return payload.agents ?? {};
  } catch (err) {
    throw new Error(
      `the vault does not decrypt with the given key (${err instanceof Error ? err.message : String(err)}). Set VAULT_KEY to the key the instance runs with.`,
    );
  }
}

export function encryptVault(agents, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(JSON.stringify({ agents }), 'utf8'), cipher.final()]);
  return JSON.stringify(
    { version: 1, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: ct.toString('base64') },
    null,
    2,
  );
}

/**
 * Plans the vault rewrite. `keyRenames` maps namespace -> {oldKey: newKey};
 * `keyDeletes` maps namespace -> [key]. Returns the new payload and what
 * changes (names only), or throws on a collision.
 */
export function planVault(agents, idMap, { keyRenames = {}, keyDeletes = {} } = {}) {
  const changes = [];
  const out = {};
  const namespaces = Object.keys(agents);
  const targetOf = new Map(namespaces.map((ns) => [ns, idMap.mapId(ns) ?? ns]));
  for (const ns of namespaces) {
    const target = targetOf.get(ns);
    if (target !== ns) {
      const clash = namespaces.find((other) => other !== ns && targetOf.get(other) === target);
      if (clash !== undefined && Object.keys(agents[clash] ?? {}).length > 0 && Object.keys(agents[ns] ?? {}).length > 0) {
        throw new Error(
          `vault namespace '${ns}' would be renamed to '${target}', which already holds ${String(Object.keys(agents[clash]).length)} key(s)`,
        );
      }
    }
  }
  for (const ns of namespaces) {
    const target = targetOf.get(ns);
    const entries = { ...(out[target] ?? {}), ...(agents[ns] ?? {}) };
    if (target !== ns) changes.push({ kind: 'namespace', from: ns, to: target, keys: Object.keys(agents[ns] ?? {}).length });
    out[target] = entries;
  }
  for (const [ns, renames] of Object.entries(keyRenames)) {
    const entries = out[ns];
    if (!entries) continue;
    for (const [from, to] of Object.entries(renames)) {
      if (!Object.prototype.hasOwnProperty.call(entries, from)) continue;
      if (Object.prototype.hasOwnProperty.call(entries, to)) {
        throw new Error(`vault key '${from}' in namespace '${ns}' would be renamed to '${to}', which exists`);
      }
      const { [from]: value, ...rest } = entries;
      out[ns] = { ...rest, [to]: value };
      changes.push({ kind: 'key', namespace: ns, from, to });
    }
  }
  for (const [ns, keys] of Object.entries(keyDeletes)) {
    const entries = out[ns];
    if (!entries) continue;
    const present = keys.filter((k) => Object.prototype.hasOwnProperty.call(entries, k));
    if (present.length === 0) continue;
    out[ns] = Object.fromEntries(Object.entries(entries).filter(([k]) => !present.includes(k)));
    changes.push({ kind: 'delete', namespace: ns, keys: present.length });
  }
  return { agents: out, changes };
}
