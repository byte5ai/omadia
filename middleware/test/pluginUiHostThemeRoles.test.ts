import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * The host theme contract (ADR 0366). A host appends a stylesheet that sets
 * the roles listed in `assets/plugin-ui/host-theme-roles.json`. The promise
 * to every host is that a role it leaves out still has a value, so no plugin
 * UI renders unstyled because a host theme is partial. These checks read the
 * committed artifact, which is what middleware serves.
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ASSETS = path.resolve(HERE, '..', 'assets', 'plugin-ui');

interface RolesFile {
  version: number;
  roles: Record<string, string[]>;
}

const rolesFile = JSON.parse(readFileSync(path.join(ASSETS, 'host-theme-roles.json'), 'utf-8')) as RolesFile;
const artifact = readFileSync(path.join(ASSETS, 'plugin-ui.css'), 'utf-8');
const roles = Object.values(rolesFile.roles).flat();

/** Roles the compat helpers read through `var(--x, fallback)`. */
const FALLBACK_IN_USE = new Set(['harness-admin-max-width', 'harness-admin-padding']);

describe('plugin UI host theme roles (ADR 0366)', () => {
  it('is version 1 and lists each role once', () => {
    assert.equal(rolesFile.version, 1);
    assert.equal(new Set(roles).size, roles.length);
  });

  for (const role of roles) {
    it(`--${role} has a value without a host theme`, () => {
      if (FALLBACK_IN_USE.has(role)) {
        assert.ok(
          artifact.includes(`var(--${role},`),
          `--${role} must be read with a fallback in plugin-ui.css`,
        );
        return;
      }
      assert.match(
        artifact,
        new RegExp(`--${role.replace(/[-]/g, '\\-')}\\s*:`),
        `--${role} must be declared in plugin-ui.css (src/theme.css)`,
      );
    });
  }
});
