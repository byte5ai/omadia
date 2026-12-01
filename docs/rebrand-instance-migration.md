# Instanz-Migration omadia → idaria (Runbook)

Einmalig pro bestehender Instanz, **vor dem ersten Boot des idaria-Images**, mit **gestopptem Kernel**. Grundlage: [ADR-0362](adr/0362-product-name-is-idaria.md) (harter Schnitt, keine Kompatibilitätsschicht im Kernel). Das Werkzeug ist ein Operator-Skript, kein Boot-Code: [`scripts/rebrand/migrate-instance.mjs`](../scripts/rebrand/migrate-instance.mjs) (Module in `scripts/rebrand/instance/`, Tests in `middleware/test/rebrand/`).

Ohne die Migration lässt der neue Kernel alle Zeilen unter `@omadia/<x>` verwaist liegen und legt `@idaria/<x>` mit Defaults neu an: LLM-Keys, Tokens, Grants, Agent-Bindungen und die Daten des Facilitators wären weg (nicht gelöscht, aber unerreichbar).

## Eigenschaften

- **Dry run ist der Default.** Geschrieben wird nur mit `--apply`. Im Dry run läuft die Datenbankarbeit in einer `READ ONLY`-Transaktion.
- **Fail closed.** Vor jeder Änderung werden geprüft: Kollisionen mit Zeilen, die schon unter der neuen Id liegen (Unique-/PK-Indizes, Vault-Namespaces, Registry-Dateien), Zielnamen von Schemas, Rollen und Objekten, Datenbankrechte, Ledger ohne Paket, Entschlüsselung des Vaults. Bei einem Befund bricht das Skript ab, **bevor** etwas geschrieben ist, und nennt das Statement, das den Befund behebt.
- **Eine Transaktion** für alles in Postgres (Zeilen, Umbenennungen von Rollen, Schema, Tabellen, Indizes, Constraints, Triggern, Funktionen, Ledger-Checksums). Nur `SET LOCAL` und `pg_try_advisory_xact_lock`, kein Session-Zustand: läuft hinter dem Neon-Transaction-Pooler (ADR-0034). Vor dem `COMMIT` plant das Skript innerhalb derselben Transaktion noch einmal; bleibt etwas übrig, folgt `ROLLBACK`.
- **Dateien:** Original zuerst in das Backup-Verzeichnis (`--backup-dir`, Default `<data-dir>/rebrand-backup-<zeit>`), dann Schreiben über Temp-Datei + `rename`. Reihenfolge: erst die Datenbank, dann die Dateien. Scheitert ein Dateischritt nach dem `COMMIT`, beendet ein zweiter Lauf die Dateien (jeder Schritt ist idempotent).
- **Idempotent.** Ein zweiter `--apply` findet nichts und sagt `nothing to do: this instance is already migrated`.
- **Jede Schreibaktion hat vorher eine Report-Zeile** (`[apply] …`). Werte von Secrets erscheinen nie, nur Namespaces, Schlüsselnamen und Anzahlen. Der Vault-Key kommt nur aus der Umgebung (`VAULT_KEY`, wie beim Kernel; sonst `<data-dir>/.dev-vault.key`), `--vault-key` wird abgelehnt.
- **Verifikation am Ende:** frischer Plan über alle Orte, für die das Skript zuständig ist, plus ein Scan jeder Text-/JSON-Spalte jedes Schemas nach dem alten Namen, mit `table.column` und Anzahl der Werte, die **exakt** eine alte Id sind (informativ; mit `--strict-residue` ein Fehler). Exit-Codes: `0` ok, `1` Fehler/abgelehnt, `2` nach `--apply` ist noch eine alte Id an einem zuständigen Ort (oder exakter Rest mit `--strict-residue`), `3` Dry run mit Blockern.

**Nicht prüfbar:** dass kein Kernel mehr läuft. Hinter einem Pooler sieht das Skript nur Pooler-Sessions (es meldet die Zahl fremder Sessions als Warnung). Den Kernel stoppen ist Sache des Operators, siehe Abläufe unten.

## Optionen

| Option | Bedeutung |
|---|---|
| `--data-dir <dir>` | Datenverzeichnis; ohne Flag wie der Kernel: Env `PLATFORM_DATA_DIR`, sonst `<middleware>/data`. Muss `installed.json` enthalten, sonst Abbruch (ein falsches Verzeichnis darf nicht wie „nichts zu tun“ aussehen) |
| `--database-url <url>` | Postgres der Instanz (oder Env `DATABASE_URL`); `--no-database` für eine Instanz ohne Postgres |
| `--uploaded-packages-dir <dir>` | ohne Flag wie der Kernel: Env `UPLOADED_PACKAGES_DIR`, sonst `<Datenverzeichnis>/.uploaded-packages` |
| `--apply` | schreiben; ohne nur Plan |
| `--backup-dir <dir>` | Ziel der Originale |
| `--plugin-package <zip\|dir>` | umbenanntes Paket eines Plugins mit Migrations-Ledger, wiederholbar (siehe „Ledger“) |
| `--skip-ledger-checksums <id>` | Checksums dieses Plugins unverändert lassen, wiederholbar |
| `--map <alt>=<neu>` | zusätzliches Id-Paar, z. B. `de.byte5.agent.geo-analyst=@idaria/agent-geo-analyst` |
| `--plugin-id <alte id>` | Plugin-Id, die nirgends mehr gelistet ist, deren Rollen/Schema aber existieren |
| `--middleware-dir <dir>` | gebaute idaria-Middleware, aus der die Kernel-Funktionen kommen (Default `middleware/` des Checkouts, im Image `/app`) |
| `--docker` | auf einem Compose-Host: Volumes veröffentlichter Apps kopieren |
| `--strict-residue` | Exit `2`, wenn irgendeine Text-Spalte einer nicht ausgenommenen Tabelle noch einen Wert hat, der exakt eine alte Id ist (sonst nur gelistet) |
| `--report <file>` | JSON-Report (ohne Secret-Werte) |

Zu Beginn druckt das Skript die aufgelösten Pfade und woher sie kommen (Flag, Env oder Default).

Namen leitet das Skript mit den Funktionen des neuen Kernels ab (`sanitizedPluginPrefix`, `archetypeDatabaseNames`, `migrationChecksum`, `listMigrationFiles`, `extractZipToDir` aus `middleware/dist`). Die **alte** Regel für Schema- und Rollennamen (Rollen-Stamm `omadia_plg_`, HMAC-Schlüssel `omadia-identifier` für Namen über 63 Zeichen) ist in `scripts/rebrand/instance/names.mjs` ausgeschrieben, weil sie im Kernel nicht mehr existiert; die Tests prüfen sie gegen Werte des Kernels vor der Umbenennung (Commit `f35435669`).

## Was migriert wird

Id-Regel: jede `@omadia/<name>` wird `@idaria/<name>`, dazu die `--map`-Paare. Es werden nur Ids getroffen, kein Freitext: ganze Werte (`id`), eingebettete Ids in strukturierten Werten (`token`: Scopes `@omadia/channel-api::c1`, `plugin:<id>:<name>`, `plugin <id>`), und in JSON nur Schlüssel und Strings ohne Leerzeichen.

| Ort | Aktion | Geprüft durch |
|---|---|---|
| `agent_plugins.plugin_id` (+ Ids in `config`) | Id / JSON | pg-Test |
| `plugin_sql_grants` (`plugin_id`, `ledger`), `plugin_mcp_grants`, `plugin_public_path_grants`, `plugin_verdicts`, `dev_repo_plugin_grants` | Id (+ Ledger-Name) | pg-Test, über `PostgresPluginSqlGrantStore` / `PostgresPublicPathGrantStore` |
| `channel_type` in `channel_bindings`, `agent_default_entries`, `agent_selections`, `agent_channel_identities`, `agent_channel_policies`, `observed_conversation_invites`, `conversation_message_subscriptions`, `conversation_reservations`, `conversation_process_messages`, `conversation_link_requests`, `open_card_questions`, `system_notice_outbox`, `agent_consultation_calls`, `conductor_awaits`, `conductor_channel_bindings`, `conductor_ephemeral_attachments` | Id | pg-Test (`channel_bindings`); übrige gleiche Regel |
| `plugin_id` in `conversation_*`, `execution_scopes` | Id | gleiche Regel |
| `agents.available_channels`, `agent_consultation_grants.channel_scope` (text[]) | Id je Element | Unit-Test (Spaltenart) |
| `routines.channel/agent_id/origin_scope/conversation_ref`, `agent_recipient_grants.channel`, `credential_ask_deliveries.channel`, `agent_triggers.delivery_channel/target`, `directory_people.source`, `directory_sync_state.source`, `credentials.owner_ref`, `credential_asks.owner_ref`, `nudge_state`, `nudge_emissions`, `agent_priorities`, `public_mcp_key_bindings`, `conductor_ephemeral_run_state` (`agent_id`) | Id / Token / JSON | gleiche Regeln; nur exakte alte Ids ändern sich |
| `agent_archetypes.source`, `generated_objects.producer/scope` | Id / Token | gleiche Regel |
| `token_usage.source` (`plugin @omadia/x`) | Token | pg-Test |
| `admin_audit.target/before/after` (nicht verkettet) | Token / JSON | pg-Test |
| `mcp_call_log.caller_agent`, `server_name` (`omadia-public-mcp` → `idaria-public-mcp`) | Id / exakt | Unit-Test |
| `platform_settings` `registry.list`: Name `omadia-public` → `idaria-public`, URL `https://hub.omadia.ai` → `https://hub.idaria.ai`; dazu der Vault-Schlüssel in `__registries__` | Sonderfall | pg-Test |
| `conductor_templates.id`, `conductor_template_versions.template_id/manifest`, `conductor_template_instantiations.template_id`, `conductor_workflows.template_id/created_by_agent`, `conductor_workflow_versions.graph`, `conductor_runs.trigger_source` | Token / JSON; der FK `conductor_template_versions_template_id_fkey` wird für die Transaktion entfernt und validierend neu angelegt | pg-Test |
| `graph_nodes.external_id/scope/properties`, `processes.scope`, `sandbox_registry.scope_key`, `publish_versions.source_scope_key`, `attachment_scope_bindings.scope_ref`, `agent_trigger_spend.scope`, `privacy_field_candidates.scope` | Token / JSON | pg-Test (`graph_nodes`) |
| `memory_files.virtual_path` (`…/plugins/@omadia/x/…`, `/memories/agents/@omadia/x`, `/memories/sessions/omadia-channel-api-…`) und Inhalt von `/memories/_plugin-trees/*.json` | Pfad / JSON | pg-Test |
| `discretion_labels.subject_id` (nur Memory-Datei-Schlüssel: der virtuelle Pfad folgt `memory_files.virtual_path`; Turn- und Prozess-Schlüssel bleiben) und `discretion_labels.labels` (Quell-Labels `{"kind":"source","system":"@omadia/x"}`); eine Kollision im Primärschlüssel `(subject_kind, subject_id)` bricht vor jedem Schreiben ab | Pfad / JSON | Unit- und pg-Test |
| `discretion_flow_audit.target` (nicht verkettet), `execution_grant_uses.asked_by` | Id | Unit- und pg-Test |
| `tasks.input`: Schlüssel `__omadia_execution_context` → `__idaria_execution_context` | JSON | pg-Test |
| `mcp_oauth_clients` mit `registered_via='cimd'` und Client-Id-URL `/.well-known/omadia-mcp-client`: Client, seine Tokens (`mcp_oauth_tokens` gleicher Issuer) und deren Vault-Refs werden **gelöscht**; der Report nennt die Server zum Neu-Autorisieren. Manuelle Clients bleiben. | löschen | pg-Test |
| Archetyp-Plugin mit eigener Datenbank: Schema `plg_omadia_<x>` → `plg_idaria_<x>`, Rollen `omadia_plg_<x>_rt/_mig` → `idaria_plg_<x>_rt/_mig` (auch für Ids, die bleiben: der Rollen-Stamm änderte sich für **jedes** Plugin), `search_path` der Rollen | umbenennen | pg-Test, danach `createArchetypeDatabase().ensure(<neue id>)` findet Schema und Zeilen |
| Objekte `plg_<alt>_*` in `public` und in Plugin-Schemas: Tabellen, Indizes, Sequenzen, Views, Constraints, Trigger, Funktionen, Typen | umbenennen, als Eigentümer (`SET LOCAL ROLE`) | pg-Test |
| Implizite Namen (Index, Constraint, Sequenz einer umbenannten Tabelle, von Postgres aus Tabelle, Spalten und Label erzeugt): neuer Name nach Postgres' `makeObjectName` aus dem **neuen** Tabellennamen, nicht Präfix-Tausch. Ein 63-Zeichen-Name, der weder implizit noch unter dem alten Präfix ist, stoppt den Lauf mit Objektnamen | Postgres-Regel | pg-Test: Namen gleich einer frischen Installation, auch bei `--map`-Paar mit ungleich langem Präfix und gekürzten Namen |
| Funktionsrümpfe, die alte Namen nennen (z. B. `plg_omadia_agent_facilitator_events_append_only()`, dessen Rumpf den Tabellennamen in der Fehlermeldung trägt; eine SQL-Funktion, die eine Tabelle liest) | per `pg_get_functiondef` neu angelegt | pg-Test (Trigger feuert mit neuem Namen, SQL-Funktion liest umbenannte Tabelle) |
| Plugin-Ledger `plg_<x>_migrations`: Checksums aus dem neuen Paket | neu berechnet | pg-Test, danach `runPluginMigrations` ohne Drift |
| Sweep über alle übrigen Tabellen jedes Schemas (Plugin-Tabellen `plg_*`, die Kernel-Tabellen aus `PLUGIN_OWNED_KERNEL_RELATIONS`, und Tabellen, die ein Plugin ohne Präfix in `public` anlegt, z. B. `notion_pages`, `notion_chunks`, `notion_index_meta` von `@omadia/integration-notion`): Text-Spalten `agent_id`, `plugin_id`, `*_plugin_id`, `channel_type`, deren Wert **exakt** eine alte Id ist (nie Teilstring), z. B. `facilitations.channel_type`, `notion_*.agent_id` (Teil des Primärschlüssels) | Id, als Eigentümer; vorher Kollisionsprüfung über jeden Unique-Index; Tabellen mit `BEFORE UPDATE`-Trigger (append-only) bleiben und werden gemeldet | pg-Test (inkl. Kollision in `notion_index_meta`) |
| `teams_conversation_refs.ref` (Knowledge-Graph 0031): Top-Level-Schlüssel `omadiaTeamAadGroupId` → `idariaTeamAadGroupId`, Wert bleibt (wie `(ref - 'omadiaTeamAadGroupId') \|\| jsonb_build_object('idariaTeamAadGroupId', ref -> 'omadiaTeamAadGroupId')`) | JSON-Schlüssel | Unit- und pg-Test |
| `installed.json` (Schlüssel, `.id`, Ids in `config`), `builtin-uninstalls.json`, `self-extensions.json` (`byPlugin`) | Schlüssel | Unit-Test |
| `scratch/_omadia_<x>/` → `_idaria_<x>/` | `rename` | Unit-Test |
| `vault.enc.json`: Namespaces `@omadia/<x>` (auch die kernelweiten: `orchestrator`, `verifier`, `orchestrator-extras`, `channel-api`, `teams-delegated`, `mcp-config`, `mcp-oauth`, `mcp-registry`), Schlüssel in `__registries__` | entschlüsseln, umbenennen, mit demselben Schlüssel neu verschlüsseln | Unit- und pg-Test mit `FileSecretVault` |
| `.uploaded-packages/`: Pakete alter Ids | Verzeichnis ins Backup, `index.json`-Eintrag weg, Report nennt Id + Version zum Neuinstallieren | Unit-Test |
| `builder/drafts.db` (`drafts.published_agent_id`, `spec_json`, `agent_workaround_state.installed_agent_id`, `builder_audit.details_json`) | eine SQLite-Transaktion, vorher Online-Backup | Unit-Test |
| `sandbox_registry.sandbox_ref` (`omadia-sbx-<hash>` → `idaria-sbx-<hash>`) | Präfix | pg-Test |
| Docker (nur `--docker`): Volumes `omadia-pub-data-<hash>` → Kopie `idaria-pub-data-<hash>` (Hilfscontainer `alpine:3`, Quelle bleibt); Container `omadia-pub-*` und `omadia-sbx-*` → `docker rename` auf `idaria-*` (laufen weiter; nie `rm`/`stop`, nie Volumes löschen); Ziel existiert schon: übersprungen und gemeldet | kopieren / umbenennen | Unit-Test mit Fake-Docker-CLI (`test/rebrand/_fakeDockerCli.ts`) |

Brand-Spalten und der JSON-Schlüssel `omadiaUserId` gehören den regulären Migrationen `0126` (Core) und `0041` (Knowledge Graph) beim Boot. Das Skript fasst sie nicht an und nennt keine dieser Spalten, also ist die Reihenfolge egal: es läuft vor dem Boot auf den alten Spaltennamen, die Boot-Migrationen danach.

## Was nicht angefasst wird

- `turn_receipts`, `audit_checkpoints`, `audit_stream_heads` und die Anchor-JSONL: hash-verkettet und signiert. Die alten Ids bleiben dort als Daten. Der Test prüft, dass die Zeilen bytegleich bleiben und `verifyChainSegment` grün ist.
- `profile_snapshot` / `profile_snapshot_asset` (Bundle-Hash): der Report zählt die Snapshots mit alten Ids; sie lassen sich in den neuen Kernel nicht mehr importieren.
- Verschlüsselte Dataset-Zellen (`dataset_rows`).
- `dev_repos.trigger_label = 'omadia-dev'`: ist zugleich das GitHub-Label des Repos; nur gemeldet.
- Freitext (Chat-Transkripte, Memory-Inhalte außer `_plugin-trees`, Beschreibungen).
- Inhalte plugin-eigener Tabellen außer den oben genannten Id-Spalten des Sweeps.
- `dev_jobs.branch` und Labels laufender Dev-Platform-Container (`ai.omadia.dev.*`): vorher auslaufen lassen. Was der Abschluss-Scan dort noch findet, steht im Report (`[info] residue: …`).
- **Absichtlich alt** (ADR-0362, nicht Sache des Skripts): die fünf behaltenen Konstanten `omadia-audit-checkpoint-v1`, `omadia/dataset-cell-encryption/v1`, `omadia/dataset-link-key/v1`, `omadia-teams-app:`, `omadia-teams-publisher`; dazu die Core-Migration `0127_agent_teams_name_prefix.sql`: bestehende Zeilen von `agent_teams_identities` behalten das Namenspräfix `omadia` (es steckt in bereits registrierten Teams-Apps), neue Zeilen bekommen `idaria`.
- Labels alter Container (`omadia.publish.*`, `omadia.sandbox.scope-hash`): Docker kann Labels nicht ändern; der Kernel findet seine Container nur über den Namen.
- Es gibt kein Dateisystem-Memory-Backend mehr (`MEMORY_BACKEND` kennt nur `postgres` und `inmemory`); ein altes `.memory/` auf dem Volume ist tote Daten.

## Ledger und `--plugin-package`

Der Migrations-Runner (`middleware/src/platform/pluginMigrations.ts`) verweigert ein Plugin, dessen angewendete Dateien sich geändert haben. Das umbenannte Plugin liefert dieselben Dateien mit neuen Tabellennamen, also ändert sich jede Checksum. Für jedes Ledger `plg_<alt>_migrations` mit Zeilen braucht `--apply` deshalb:

- das umbenannte Paket (`--plugin-package <zip|dir>`): Das Skript liest `manifest.yaml`, nimmt das Paket, dessen `permissions.sql.ledger` dem neuen Ledger-Namen entspricht, prüft, dass **jede angewendete Datei im Paket liegt** (sonst Abbruch: falsches Paket), und schreibt die Checksums mit `migrationChecksum` neu. Dateien, die das Paket zusätzlich liefert, wendet der Kernel beim Boot an; der Report nennt sie. Gebündelte Pakete (`middleware/packages/*`) liest das Skript selbst.
- oder `--skip-ledger-checksums <id>`: Checksums bleiben, der Kernel verweigert das Plugin, falls dessen Dateien sich geändert haben.

Ohne beides lehnt `--apply` ab. Das Paket vom Hub: `GET https://hub.idaria.ai/registry/index.json`, Eintrag des Plugins, `download_url` der Version, die die Instanz nach der Migration installiert.

## Neuinstallation hochgeladener Pakete

Ob ein hochgeladenes Paket weg muss, entscheidet, was es **importiert**, nicht seine Id: Ein Paket, dessen `package.json` (`dependencies`, `peerDependencies`, `optionalDependencies`) oder dessen gebautes JavaScript `@omadia/` nennt, lädt unter dem neuen Kernel nicht. Das Skript verschiebt sein Verzeichnis ins Backup und entfernt den `index.json`-Eintrag. Zwei Fälle:

- **Alte Id** (`@omadia/<x>`): Config, Secrets und Grants liegen nach der Migration unter `@idaria/<x>`. Neu holen vom Hub: `POST /api/v1/install/registry/<id url-kodiert>` (oder der Install-Knopf im Store).
- **Id bleibt** (`de.byte5.agent.monty-python`, `de.byte5.agent.seo-dashboard`, `de.byte5.agent.x` auf der Azure-Instanz): `installed.json`-Eintrag, Config, Vault und Grants bleiben **unverändert**; der Report listet sie unter `reinstall-rebuilt` mit Id und Version. Ein gegen `@idaria/*` neu gebautes Paket hochladen: `POST /api/v1/install/packages/upload`.

Was der Kernel beim Boot mit einem solchen Eintrag ohne Paket tut (`middleware/src/plugins/packagelessEntries.ts`): Er bleibt gelistet, läuft nicht, und es wird **nichts** entfernt oder gelöscht; der Kernel schreibt eine Warnzeile pro Boot („… no package and … not running … Nothing is removed automatically“). Kein Laufzeitpfad besucht den Eintrag, weil die Runtimes über die Pakete laufen, nicht über die Registry.

Der Ingest (`packageUploadService.ts`) vergleicht nur mit dem Paket-Speicher, nicht mit `installed_version`, schreibt keine Config und aktiviert das Plugin mit der vorhandenen Config, weil der Registry-Eintrag `active` ist. Der Store-Knopf ruft danach noch `createInstallJob`, der mit **409 `install.already_installed` „uninstall first“** antwortet (`installService.ts:241`). Das ist erwartet; das Plugin läuft dann schon.

**Nie deinstallieren.** `DELETE /api/v1/install/installed/<id>` löscht Bindungen, Vault-Namespace und Grants (`installService.ts:985–1014`). Die Fehlermeldung empfiehlt genau das.

Voraussetzung: `index.json` hat **keinen** Eintrag unter der neuen Id (ein veralteter Eintrag verhindert die Wiederherstellung); das Skript bricht in dem Fall ab. `installed_version` bleibt auf der alten Nummer, bis zum ersten Update im Store.

**Veraltete Einträge** (Zeilen in `agent_plugins` für längst entfernte Plugins, alte Einträge im Upload-Index) werden wie alles andere umbenannt. Kollidiert eine davon mit einer Zeile unter der neuen Id, nennt der Abbruch Tabelle, Schlüssel und Werte. Ob die alte Zeile gelöscht wird, entscheidet der Operator; das Skript löscht nie Zeilen (Ausnahme: die CIMD-OAuth-Clients oben).

## Vor dem Umstieg

- **Dev-Platform-Jobs auslaufen lassen.** Laufende Job-Container und Fly-Maschinen tragen Labels `ai.omadia.dev.*`, die das umbenannte Plugin nicht mehr erkennt. Keine neuen Jobs starten, bis alle laufenden fertig sind; `dev_jobs.branch` wird nicht umgeschrieben (Owner-Entscheidung: auslaufen lassen statt umschreiben).
- **Pakete bereitlegen** (umbenannte Plugins mit Ledger), Stand 2026-11-29:
  - Facilitator: `--plugin-package idaria-agent-facilitator-1.9.0.zip`
  - Dev Platform: `--plugin-package idaria-dev-platform-0.5.0.zip` (Checksums bleiben gleich, nur der Name der Ledger-Tabelle ändert sich)
  - Channel Teams: `--plugin-package idaria-channel-teams-0.49.0.zip`
- **Id-Paar** für den Geo-Analysten (alte Id außerhalb des Scopes): `--map de.byte5.agent.geo-analyst=@idaria/agent-geo-analyst`.
- **Secrets/Env:** Auf Fly tragen nur `OMADIA_UPDATER_TOKEN` und `OMADIA_UPDATER_URL` den alten Namen. Vor dem ersten idaria-Boot `IDARIA_UPDATER_TOKEN` / `IDARIA_UPDATER_URL` mit denselben Werten setzen, die alten nach dem erfolgreichen Boot entfernen (`fly secrets unset`).
- **Erwartete Logzeile beim ersten Boot:** für jede umbenannte Plugin-Rolle `[archetype-db] <id>: password of <rolle> refused, setting the derived one again`. Das ist die Selbstheilung, kein Fehler.

## Was auf den beiden Instanzen zu erwarten ist (Erkundung 2026-11-29)

- **Fly** (`odoo-bot-middleware`): drei Ledger mit Zeilen (Facilitator 12, Dev Platform 9, Channel Teams 2 Dateien), deshalb sind die drei `--plugin-package`-Zips **Pflicht**. Keine CIMD-Clients, keine Sandboxes, keine veröffentlichten Apps, keine Dev-Jobs: `--docker` ist auf keiner der beiden Instanzen nötig. 8 Profil-Snapshots werden nicht mehr importierbar. Neon: der User ist Owner mit `CREATEROLE` auf PostgreSQL 17 über einen `-pooler`-Host; der direkte Host heißt gleich ohne `-pooler` (ungetestet).
- **Azure-Host**: Kernel v0.195.0, also ein Monat Core-Migrationen hinter `main`. Das Skript läuft **vor** diesem ersten idaria-Boot gegen das **alte** Schema; Tabellen und Spalten, die es dort noch nicht gibt, überspringt es mit einer `[info] db: skipped, not in this schema …`-Zeile (getestet gegen ein Schema nur mit den Core-Migrationen vor 0100, `migrateInstanceOldSchema.pg.test.ts`). Die Boot-Migrationen danach legen sie an.

## Ablauf Fly (Neon hinter dem Pooler, Volume `/data`)

> **Stand 2026-11-30:** byte5s Fly-Instanz `odoo-bot-middleware` wurde mit diesem Ablauf migriert und danach abgeschaltet (ADR-0363). Der Abschnitt bleibt als Vorlage für andere Fly-Instanzen stehen; der App-Name ist ein Beispiel.

Das Skript braucht die **neue** Middleware (`/app` im idaria-Image) und das Volume. Der Kernel darf dabei nicht laufen. Deshalb: neues Image bauen, die Maschine mit diesem Image und einem Schlaf-Entrypoint starten, migrieren, dann regulär deployen.

Pfade auf der Maschine: ein 1-GB-Volume unter `/data` (rund 382 MB frei), `PLATFORM_DATA_DIR=/data/vault` (dort liegen `installed.json`, `vault.enc.json`, `builder/drafts.db`), `UPLOADED_PACKAGES_DIR=/data/uploaded-packages`. Das Skript liest beide aus der Maschinen-Env; `--data-dir /data/vault` steht trotzdem explizit da. Backups des Skripts bleiben unter 100 MB und liegen auf dem Volume unter `/data/_backups/` (nur die Dateien, die es ändert, keine anderen Verzeichnisse). Die Datenbank-Sicherung ist der Neon-Branch.

```bash
# 0. Sichern: Neon-Branch (Snapshot) ist das Datenbank-Backup; dazu ein Volume-Snapshot.
neonctl branches create --project-id <projekt> --name pre-idaria-$(date +%Y%m%d)
fly volumes list -a odoo-bot-middleware
fly volumes snapshots create <volume-id> -a odoo-bot-middleware

# 1. Secrets mit neuem Namen setzen (gleiche Werte), noch ohne Deploy; die alten erst nach dem Boot entfernen.
fly secrets set --stage -a odoo-bot-middleware IDARIA_UPDATER_TOKEN=… IDARIA_UPDATER_URL=…

# 2. Neues Image bauen, ohne zu deployen (aus einem sauberen Worktree am Ziel-Commit).
fly deploy --build-only --push --image-label idaria-migrate -a odoo-bot-middleware \
  --build-arg IDARIA_VERSION=sha-$(git rev-parse --short=8 HEAD)

# 3. Maschine stoppen und mit dem neuen Image schlafend starten (Kernel läuft nicht).
fly machine list -a odoo-bot-middleware
fly machine update <machine-id> -a odoo-bot-middleware \
  --image registry.fly.io/odoo-bot-middleware:idaria-migrate \
  --entrypoint "sleep" --command "infinity" --skip-health-checks --yes

# 4. Werkzeug und Pakete auf die Maschine bringen.
tar czf /tmp/rebrand.tgz scripts/rebrand
fly ssh sftp shell -a odoo-bot-middleware     # put /tmp/rebrand.tgz /tmp/rebrand.tgz
                                              # put <paket>.zip /tmp/<paket>.zip
fly ssh console -a odoo-bot-middleware -C "tar xzf /tmp/rebrand.tgz -C /tmp"

# 5. Dry run, dann apply (DATABASE_URL, VAULT_KEY und PLATFORM_DATA_DIR stehen in der Maschinen-Env).
fly ssh console -a odoo-bot-middleware -C "node /tmp/scripts/rebrand/migrate-instance.mjs \
  --middleware-dir /app --data-dir /data/vault \
  --plugin-package /tmp/idaria-agent-facilitator-1.9.0.zip \
  --plugin-package /tmp/idaria-dev-platform-0.5.0.zip \
  --plugin-package /tmp/idaria-channel-teams-0.49.0.zip \
  --map de.byte5.agent.geo-analyst=@idaria/agent-geo-analyst \
  --report /tmp/rebrand-report-dry.json"
fly ssh console -a odoo-bot-middleware -C "node /tmp/scripts/rebrand/migrate-instance.mjs \
  --middleware-dir /app --data-dir /data/vault \
  --backup-dir /data/_backups/rebrand-$(date +%Y%m%d) \
  --plugin-package /tmp/idaria-agent-facilitator-1.9.0.zip \
  --plugin-package /tmp/idaria-dev-platform-0.5.0.zip \
  --plugin-package /tmp/idaria-channel-teams-0.49.0.zip \
  --map de.byte5.agent.geo-analyst=@idaria/agent-geo-analyst \
  --apply --strict-residue --report /data/_backups/rebrand-report.json"
# Zweiter Lauf muss "already migrated" melden:
fly ssh console -a odoo-bot-middleware -C "node /tmp/scripts/rebrand/migrate-instance.mjs --middleware-dir /app --data-dir /data/vault"

# 6. Regulär deployen (setzt Entrypoint und Command aus fly.toml zurück) und /health prüfen.
fly deploy -a odoo-bot-middleware --build-arg IDARIA_VERSION=sha-<8>
#    Danach die alten Secrets entfernen:
fly secrets unset -a odoo-bot-middleware OMADIA_UPDATER_TOKEN OMADIA_UPDATER_URL

# 7. Nacharbeiten aus dem Report ([operator]-Zeilen): Pakete per
#    POST /api/v1/install/registry/<id> neu holen, MCP-Server neu autorisieren.
```

Der `--map`-Eintrag gilt nur, wenn die Instanz dieses Plugin hat; der Dry run zeigt es.

> **Wenn Neon eine Umbenennung ablehnt:** Der `DATABASE_URL` auf Fly zeigt auf den Neon-Pooler (`-pooler` im Host). Das Skript arbeitet in einer Transaktion und meldet den Pooler. Lehnt Neon dort ein `ALTER ROLE … RENAME` oder `ALTER SCHEMA … RENAME` ab, ist vorher nichts geschrieben worden: den Lauf mit der direkten Verbindung wiederholen, `--database-url` mit demselben Host ohne `-pooler` (diese Variante ist ungetestet).

Rechte: Der Kernel-User braucht `CREATEROLE` und `ADMIN OPTION` auf den Plugin-Rollen (hat er, er hat sie angelegt), `SET` auf die Migrationsrollen (`GRANT … WITH SET TRUE`, ebenfalls vom Kernel gesetzt) und für das Umbenennen eines Schemas `CREATE … WITH GRANT OPTION` auf der Datenbank: Das Skript gibt der Migrationsrolle `CREATE ON DATABASE` nur innerhalb der Transaktion und nimmt es vor dem `COMMIT` zurück. Fehlt eines, nennt der Abbruch das `GRANT`.

Passwörter der umbenannten Rollen: Beim Boot meldet sich der Kernel mit dem aus dem **neuen** Rollennamen abgeleiteten Passwort an. Lehnt der Server ab (`28P01`), setzt `verifyLogin` das Passwort neu (`archetypeDatabase.ts`, `verifyLogin`); `ensureRole` setzt den `search_path`, falls er fehlt (das Skript setzt ihn schon in der Transaktion). Beides prüft der pg-Test: `ensure()` mit der neuen Id meldet sich an und liest die alten Zeilen.

## Ablauf Compose-Host (z. B. Azure-VM)

Auf einem Compose-Host hat sich zusätzlich der Datenbank-Login geändert: Das neue `docker-compose.yaml` setzt `DATABASE_URL=postgresql://idaria:idaria@postgres:5432/idaria`, das bestehende Volume `postgres-data` wurde aber mit Rolle und Datenbank `omadia` initialisiert (`POSTGRES_*` wirkt nur beim ersten Start). Entweder in einem Override weiter die alten Werte nutzen, oder Rolle und Datenbank umbenennen (getestet auf `pgvector/pgvector:pg17`):

```bash
cd /data/stack                                   # Verzeichnis des Stacks
docker compose stop middleware web-ui            # Kernel stoppen, Postgres läuft weiter
docker compose exec postgres pg_dumpall -U omadia > /data/pre-idaria.sql   # Sicherung
tar czf /data/pre-idaria-data.tgz -C <volume-pfad von middleware-data> .   # Sicherung des Data-Volumes

# Rolle und Datenbank umbenennen (die Session darf nicht die umzubenennende Rolle sein):
docker compose exec postgres psql -U omadia -d postgres -c "CREATE ROLE rebrand_tmp LOGIN SUPERUSER PASSWORD 'tmp'"
docker compose exec -e PGPASSWORD=tmp postgres psql -h 127.0.0.1 -U rebrand_tmp -d postgres \
  -c "ALTER ROLE omadia RENAME TO idaria" -c "ALTER ROLE idaria PASSWORD 'idaria'" \
  -c "ALTER DATABASE omadia RENAME TO idaria"
docker compose exec -e PGPASSWORD=idaria postgres psql -h 127.0.0.1 -U idaria -d postgres -c "DROP ROLE rebrand_tmp"

# Neue Images holen (compose-Datei und .env auf den idaria-Stand gebracht, OMADIA_* -> IDARIA_*):
docker compose pull middleware web-ui

# Dry run und apply im neuen Image, ohne den Kernel zu starten:
docker compose run --rm --no-deps -v "$PWD/scripts/rebrand:/rebrand:ro" -v /tmp/pkgs:/pkgs:ro \
  --entrypoint node middleware /rebrand/migrate-instance.mjs \
  --middleware-dir /app --data-dir /data --plugin-package /pkgs/<paket>.zip --docker
docker compose run --rm --no-deps -v "$PWD/scripts/rebrand:/rebrand:ro" -v /tmp/pkgs:/pkgs:ro \
  --entrypoint node middleware /rebrand/migrate-instance.mjs \
  --middleware-dir /app --data-dir /data --plugin-package /pkgs/<paket>.zip --apply --report /data/rebrand-report.json

docker compose up -d
```

`--docker` braucht einen erreichbaren Docker-Daemon im Container (Socket gemountet, z. B. `-v /var/run/docker.sock:/var/run/docker.sock`); sonst meldet das Skript, was zu tun ist, und das geht vom Host aus:

```bash
docker volume create idaria-pub-data-<hash>
docker run --rm -v omadia-pub-data-<hash>:/from:ro -v idaria-pub-data-<hash>:/to alpine:3 sh -c 'cp -a /from/. /to/'
docker rename omadia-pub-<digest> idaria-pub-<digest>      # je veröffentlichter App-Version
docker rename omadia-sbx-<digest> idaria-sbx-<digest>      # je Sandbox
```

**Warum umbenennen statt entfernen.** Der umbenannte Kernel findet Container nur über den Namen (`dockerPublishRuntime.ts`: `idaria-pub-<sha256(appId:version)[0:24]>`, `portFor`; `dockerSandbox.ts`: `idaria-sbx-…` über das gespeicherte `sandbox_ref`). Ein entfernter Container ließe sich **nicht** wiederherstellen: Die Dateien einer veröffentlichten App liegen nur im Container (`publish_versions` speichert Entrypoint, Verzeichnis-Hash und Quell-Scope, keine Dateien), `publish_rollback` setzt nur den Zeiger um, und es gibt keinen Admin-Endpunkt, der eine gespeicherte Version neu ausrollt; eine neue Version entsteht nur, wenn ein Agent mit dem `publish`-Tool aus seiner Sandbox neu veröffentlicht, und auch die Sandbox läge dann nicht mehr vor. `docker rename` hält den Container und den per `docker exec` gestarteten App-Prozess am Laufen.

**Daten veröffentlichter Apps.** Ein umbenannter Container schreibt weiter in sein **altes** Volume `omadia-pub-data-<hash>`. Die Kopie `idaria-pub-data-<hash>` bekommt erst die nächste Version, die der Kernel veröffentlicht. Bevor ein Agent eine neue Version einer App mit Daten veröffentlicht, die Kopie mit dem `docker run … cp -a`-Befehl oben auffrischen. Die alten Volumes bleiben als Sicherung, bis keine alte Version mehr läuft.

**Sandboxes ohne `--docker`.** `sandbox_ref` wird trotzdem umgeschrieben; der Kernel findet dann keinen Container und legt `idaria-sbx-<hash>` neu und leer an. Der alte Container bleibt als Waise liegen (sein Arbeitsverzeichnis ist nicht übernommen).

Auf dem Compose-Host verbindet sich das Skript als Superuser (`idaria`), die Rechteprüfungen entfallen dort.

## Compose-Host mit externer Datenbank (Azure-VM)

Die zweite Instanz ist ein Compose-Host, dessen Datenbank ein **Azure Database for PostgreSQL Flexible Server** ist: kein `postgres`-Container im Compose, der User ist Owner der Datenbank mit `CREATEROLE`, kein Superuser. `DATABASE_URL` kommt aus der `.env` des Hosts und **bleibt, wie er ist**: keine Umbenennung von Rolle oder Datenbank (der Abschnitt oben gilt nur für den Compose-eigenen Postgres).

```bash
cd /data/stack
# 1. Sichern: Point-in-time-Restore-Punkt des Providers notieren oder pg_dump; Data-Volume als tar.
pg_dump "$DATABASE_URL" -Fc -f /data/pre-idaria.dump
docker compose stop middleware web-ui updater

# 2. Neue Compose-Dateien einspielen (Images ghcr.io/byte5ai/idaria-*), in .env OMADIA_VERSION -> IDARIA_VERSION
#    (und jede andere OMADIA_*-Variable), DATABASE_URL unverändert lassen.
docker compose pull

# 3. Dry run und apply im neuen Image, ohne den Kernel zu starten (VAULT_KEY und DATABASE_URL aus der .env).
docker compose run --rm --no-deps -v "$PWD/scripts/rebrand:/rebrand:ro" -v /tmp/pkgs:/pkgs:ro \
  --entrypoint node middleware /rebrand/migrate-instance.mjs --middleware-dir /app \
  --plugin-package /pkgs/<paket>.zip
docker compose run --rm --no-deps -v "$PWD/scripts/rebrand:/rebrand:ro" -v /tmp/pkgs:/pkgs:ro \
  --entrypoint node middleware /rebrand/migrate-instance.mjs --middleware-dir /app \
  --plugin-package /pkgs/<paket>.zip --apply --strict-residue --report /data/rebrand-report.json

# 4. Updater-Container aus der neuen Compose-Datei neu anlegen: der alte zieht weiter die alten Image-Namen.
docker compose up -d --force-recreate updater
docker compose up -d
```

Ohne `--data-dir` nimmt das Skript `PLATFORM_DATA_DIR` aus der Compose-Env (`/data`) und bricht ab, wenn dort kein `installed.json` liegt. Der erste Boot wendet danach die Core-Migrationen seit v0.195.0 an; das Skript hat vorher nur die Tabellen umgeschrieben, die es schon gab.

## Zurück

- Postgres: Neon-Branch bzw. `pg_dumpall`-Sicherung zurückspielen. Ein abgebrochener Lauf hat nichts geschrieben (eine Transaktion).
- Dateien: Originale liegen unter `<backup-dir>/data/…` (gleiche relative Pfade), Pakete unter `<backup-dir>/uploaded-packages/`, `drafts.db` als SQLite-Backup. Zurückkopieren, dann das alte Image starten.

## Wenn etwas übrig bleibt

- Exit `2` nach `--apply`: Die `[warn] verify: still old: …`-Zeilen nennen den Ort. Ein zweiter Lauf behebt Dateischritte, die nach dem `COMMIT` abgebrochen sind.
- `[warn] blocker: …`: der Befund und das Statement, das ihn behebt. Häufig: Zeilen unter der neuen Id, weil ein idaria-Kernel schon gebootet hat; zuerst prüfen, dass sie nichts Wichtiges enthalten, dann löschen und neu laufen lassen.
- `[info] residue: …`: der alte Name steht noch in einer Spalte, für die das Skript nicht zuständig ist (Receipts, Freitext, Plugin-Daten). Das ist Information, kein Fehler.
