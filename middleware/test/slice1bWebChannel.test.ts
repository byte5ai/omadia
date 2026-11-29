import { strict as assert } from 'node:assert';
import { randomBytes } from 'node:crypto';
import { describe, it } from 'node:test';

import {
  signSession,
  verifySession,
  type SessionClaims,
} from '../src/auth/sessionJwt.js';

/**
 * Slice 1b-channel-web — session JWT carries the cluster-root
 * `idaria_user_id` after a successful Admin-UI login. Three surfaces:
 *
 *   1. JWT round-trip preserves the field when present.
 *   2. Old tokens without the field still verify (backward-compat).
 *   3. Empty / non-string values are normalised to undefined.
 *
 * The chat.ts precedence (req.session.idaria_user_id > x-user-id
 * header) is exercised by the live login smoke
 * (`scripts/smoke/slice-1b-web-login.ts`) and not here — that path
 * threads through Express middleware + cookie parsing, which is what
 * the smoke is for.
 */

const KEY = new Uint8Array(randomBytes(64));

describe('Slice 1b-channel-web · sessionJwt idaria_user_id round-trip', () => {
  const base: SessionClaims = {
    sub: 'aad-oid-test',
    email: 'alice@example.com',
    display_name: 'Alice',
    role: 'admin',
    provider: 'entra',
  };

  it('preserves idaria_user_id across sign+verify', async () => {
    const idariaUserId = '11111111-2222-3333-4444-555555555555';
    const token = await signSession(
      { ...base, idaria_user_id: idariaUserId },
      KEY,
    );
    const verified = await verifySession(token, KEY);
    assert.equal(verified.idaria_user_id, idariaUserId);
  });

  it('verifies legacy tokens without idaria_user_id (backward-compat)', async () => {
    const token = await signSession(base, KEY);
    const verified = await verifySession(token, KEY);
    assert.equal(verified.idaria_user_id, undefined);
    assert.equal(verified.provider, 'entra');
    assert.equal(verified.sub, 'aad-oid-test');
  });

  it('drops empty-string idaria_user_id (treats as undefined)', async () => {
    const token = await signSession(
      { ...base, idaria_user_id: '' },
      KEY,
    );
    const verified = await verifySession(token, KEY);
    assert.equal(verified.idaria_user_id, undefined);
  });

  it('works for both providers (local + entra)', async () => {
    const idariaUserId = '99999999-aaaa-bbbb-cccc-dddddddddddd';
    const localToken = await signSession(
      {
        sub: 'alice@example.com',
        email: 'alice@example.com',
        display_name: 'Alice',
        role: 'admin',
        provider: 'local',
        idaria_user_id: idariaUserId,
      },
      KEY,
    );
    const local = await verifySession(localToken, KEY);
    assert.equal(local.provider, 'local');
    assert.equal(local.idaria_user_id, idariaUserId);
  });
});
