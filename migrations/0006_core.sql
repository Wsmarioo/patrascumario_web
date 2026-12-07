-- Retain all historical rows, including evidence from superseded decisions.
CREATE TABLE migration_review (
  kind TEXT NOT NULL, record_id INTEGER NOT NULL, evidence TEXT NOT NULL,
  resolution TEXT NOT NULL DEFAULT '', PRIMARY KEY(kind,record_id)
);
ALTER TABLE leads ADD COLUMN identity_exception INTEGER NOT NULL DEFAULT 0;
ALTER TABLE leads ADD COLUMN approval_evidence TEXT NOT NULL DEFAULT '';
INSERT INTO migration_review(kind, record_id, evidence)
SELECT 'approval', id, json_object('basis',eligibility_basis,'verified_at',verified_at,
  'method',contact_method,'contact',contact_value,'status',status) FROM leads WHERE outreach_eligible != 0;
UPDATE leads SET outreach_eligible=0, verified_at='', eligibility_basis='pending_review', version=version+1
WHERE outreach_eligible != 0;

DROP INDEX IF EXISTS idx_leads_identity;
DROP INDEX IF EXISTS idx_leads_source_lead_id;
INSERT INTO migration_review(kind,record_id,evidence)
SELECT 'identity', id, json_object('key',normalized_key,'source_id',source_lead_id) FROM leads
WHERE (normalized_key,contact_method,contact_value) IN
 (SELECT normalized_key,contact_method,contact_value FROM leads GROUP BY 1,2,3 HAVING count(*)>1)
 OR source_lead_id IN (SELECT source_lead_id FROM leads WHERE source_lead_id!='' GROUP BY 1 HAVING count(*)>1);
UPDATE leads SET identity_exception=1 WHERE id IN (SELECT record_id FROM migration_review WHERE kind='identity');
CREATE UNIQUE INDEX idx_leads_identity ON leads(normalized_key,contact_method,contact_value) WHERE identity_exception=0;
CREATE UNIQUE INDEX idx_leads_source_lead_id ON leads(source_lead_id) WHERE source_lead_id!='' AND identity_exception=0;
CREATE TRIGGER leads_identity_insert BEFORE INSERT ON leads WHEN NEW.identity_exception!=0 OR EXISTS
 (SELECT 1 FROM leads WHERE identity_exception=1 AND ((normalized_key,contact_method,contact_value)=
 (NEW.normalized_key,NEW.contact_method,NEW.contact_value) OR (source_lead_id!='' AND source_lead_id=NEW.source_lead_id)))
BEGIN SELECT RAISE(ABORT,'UNIQUE historical identity requires review'); END;

-- Historical Facebook URLs, local numbers and uncertain values require explicit reconciliation.
INSERT OR IGNORE INTO suppressions(created_at,channel,normalized_value,reason,notes)
SELECT updated_at,contact_method,contact_value,'opt_out','Historical lead status'
FROM leads WHERE status='Opted Out' AND contact_value!='';
CREATE TABLE suppression_upgrade AS SELECT *, replace(replace(replace(replace(replace(replace(
 trim(normalized_value),'+',''),' ',''),'-',''),'(',''),')',''),'.','') AS digits FROM suppressions;
INSERT INTO migration_review(kind,record_id,evidence,resolution)
SELECT 'suppression',id,json_object('channel',channel,'value',normalized_value,'reason',reason,'notes',notes),
 CASE WHEN channel IN ('Phone','WhatsApp','All') AND length(digits) BETWEEN 7 AND 15
 AND digits NOT GLOB '*[^0-9]*' AND digits NOT LIKE '0%' THEN 'canonical phone retained'
 WHEN channel IN ('Email','All') AND normalized_value LIKE '%@%.%'
 AND trim(normalized_value) NOT GLOB '*[^!-~]*' AND normalized_value NOT LIKE '%/%'
 AND normalized_value NOT LIKE '%:%' THEN 'canonical email retained'
 ELSE '' END FROM suppression_upgrade;
INSERT OR IGNORE INTO suppressions(created_at,channel,normalized_value,reason,notes)
SELECT created_at,channel,CASE WHEN r.resolution='canonical phone retained' THEN digits ELSE lower(trim(u.normalized_value)) END,
 reason,notes FROM suppression_upgrade u JOIN migration_review r ON r.kind='suppression' AND r.record_id=u.id
 WHERE r.resolution!='';
DROP TABLE suppression_upgrade;

CREATE VIEW suppressed_leads AS SELECT l.id FROM leads l WHERE EXISTS (
 SELECT 1 FROM suppressions s WHERE s.normalized_value=l.contact_value AND
 (s.channel='All' OR s.channel=l.contact_method OR
 (s.channel IN ('WhatsApp','Phone') AND l.contact_method IN ('WhatsApp','Phone'))));
CREATE TRIGGER suppress_leads AFTER INSERT ON suppressions BEGIN
 UPDATE leads SET outreach_eligible=0, eligibility_basis='suppressed', verified_at='', approval_evidence='',
 status='Opted Out', version=version+1 WHERE contact_value=NEW.normalized_value AND id IN suppressed_leads;
END;
INSERT INTO migration_review(kind,record_id,evidence,resolution)
SELECT 'suppressed_status',id,json_object('status',status,'updated_at',updated_at),'preserved before opt-out'
FROM leads WHERE id IN suppressed_leads AND status!='Opted Out';
UPDATE leads SET outreach_eligible=0, eligibility_basis='suppressed', status='Opted Out' WHERE id IN suppressed_leads;

CREATE VIEW unsafe_approvals AS SELECT id FROM leads WHERE outreach_eligible!=0 AND (
 outreach_eligible!=1 OR contact_value='' OR country NOT GLOB '[A-Z][A-Z]' OR julianday(verified_at) IS NULL OR trim(approval_evidence)=''
 OR contact_method NOT IN ('Email','Phone','WhatsApp','Facebook')
 OR (contact_method IN ('Phone','WhatsApp') AND (contact_value GLOB '*[^0-9]*' OR length(contact_value) NOT BETWEEN 7 AND 15 OR contact_value LIKE '0%'))
 OR (contact_method='Email' AND (lower(trim(contact_value))!=contact_value OR contact_value NOT LIKE '%@%.%'))
 OR (contact_method='Facebook' AND contact_value NOT LIKE 'https://%')
 OR eligibility_basis NOT IN ('express_consent','b2b_verified','inbound_request','manual_verified')
 OR identity_exception!=0 OR status='Opted Out' OR id IN suppressed_leads
 OR EXISTS(SELECT 1 FROM migration_review WHERE kind='suppression' AND resolution=''));
CREATE TRIGGER approval_insert AFTER INSERT ON leads BEGIN
 SELECT RAISE(ABORT,'Invalid recipient approval') WHERE NEW.id IN unsafe_approvals;
 UPDATE leads SET status='Opted Out', eligibility_basis='suppressed' WHERE id=NEW.id AND id IN suppressed_leads;
END;
CREATE TRIGGER approval_update AFTER UPDATE ON leads BEGIN
 SELECT RAISE(ABORT,'Invalid recipient approval') WHERE NEW.id IN unsafe_approvals OR
 (NEW.outreach_eligible!=0 AND (OLD.contact_method,OLD.contact_value,OLD.country)!=(NEW.contact_method,NEW.contact_value,NEW.country));
END;

-- Each committed action is one quota unit. No counter to reconcile after interruption.
CREATE INDEX actions_by_type_day ON automation_actions(action_type,created_at);
ALTER TABLE automation_actions ADD COLUMN recipient_key TEXT;
CREATE UNIQUE INDEX actions_recipient_day ON automation_actions(substr(created_at,1,10),recipient_key) WHERE recipient_key IS NOT NULL;
ALTER TABLE daily_quotas RENAME TO historical_daily_quotas;
DROP TABLE automation_locks;
ALTER TABLE notifications ADD COLUMN retry_at TEXT NOT NULL DEFAULT '';
UPDATE notifications SET status='ambiguous' WHERE status IN ('failed','sending') OR (status='pending' AND attempts>0);
UPDATE notifications SET status='held' WHERE status='pending';
UPDATE automation_state SET value='false' WHERE key='owner_notifications_enabled';
CREATE TRIGGER hold_disabled_alert AFTER INSERT ON notifications WHEN NEW.status='pending' AND
 COALESCE((SELECT value FROM automation_state WHERE key='owner_notifications_enabled'),'false')!='true'
 BEGIN UPDATE notifications SET status='held' WHERE id=NEW.id; END;
CREATE TRIGGER hold_alert_backlog AFTER UPDATE OF value ON automation_state WHEN
 NEW.key='owner_notifications_enabled' AND NEW.value='false'
 BEGIN UPDATE notifications SET status='held' WHERE status IN ('pending','failed'); END;

-- Preserve the identity of unresolved rows during ordinary edits.
CREATE TRIGGER review_identity_update BEFORE UPDATE OF normalized_key,source_lead_id,contact_value,contact_method,identity_exception ON leads
WHEN (OLD.normalized_key,OLD.source_lead_id,OLD.contact_value,OLD.contact_method,OLD.identity_exception)
 != (NEW.normalized_key,NEW.source_lead_id,NEW.contact_value,NEW.contact_method,NEW.identity_exception)
 AND (NEW.identity_exception!=0 OR EXISTS(SELECT 1 FROM leads h WHERE h.id!=NEW.id AND h.identity_exception=1 AND
 ((h.normalized_key,h.contact_method,h.contact_value)=(NEW.normalized_key,NEW.contact_method,NEW.contact_value)
 OR (h.source_lead_id!='' AND h.source_lead_id=NEW.source_lead_id))))
BEGIN SELECT RAISE(ABORT,'UNIQUE historical identity requires review'); END;

-- Record owner decisions independently of later edits to the lead.
CREATE TABLE approval_history (
 id INTEGER PRIMARY KEY, lead_id INTEGER NOT NULL, recorded_at TEXT NOT NULL,
 method TEXT NOT NULL, recipient TEXT NOT NULL, market TEXT NOT NULL, eligible INTEGER NOT NULL,
 basis TEXT NOT NULL, evidence TEXT NOT NULL
);
CREATE TRIGGER record_initial_approval AFTER INSERT ON leads WHEN NEW.outreach_eligible=1 BEGIN
 INSERT INTO approval_history(lead_id,recorded_at,method,recipient,market,eligible,basis,evidence)
 VALUES(NEW.id,NEW.updated_at,NEW.contact_method,NEW.contact_value,NEW.country,1,NEW.eligibility_basis,NEW.approval_evidence);
END;
CREATE TRIGGER record_changed_approval AFTER UPDATE ON leads WHEN
 (OLD.outreach_eligible,OLD.eligibility_basis,OLD.approval_evidence)!=(NEW.outreach_eligible,NEW.eligibility_basis,NEW.approval_evidence)
 AND (OLD.outreach_eligible=1 OR NEW.outreach_eligible=1) BEGIN
 INSERT INTO approval_history(lead_id,recorded_at,method,recipient,market,eligible,basis,evidence)
 VALUES(NEW.id,strftime('%Y-%m-%dT%H:%M:%fZ','now'),CASE WHEN NEW.outreach_eligible THEN NEW.contact_method ELSE OLD.contact_method END,
 CASE WHEN NEW.outreach_eligible THEN NEW.contact_value ELSE OLD.contact_value END,CASE WHEN NEW.outreach_eligible THEN NEW.country ELSE OLD.country END,
 NEW.outreach_eligible,NEW.eligibility_basis,NEW.approval_evidence);
END;
CREATE TRIGGER record_opt_out AFTER UPDATE OF status ON leads WHEN NEW.status='Opted Out' AND OLD.status!='Opted Out' AND NEW.contact_value!='' AND NEW.id NOT IN suppressed_leads
BEGIN INSERT OR IGNORE INTO suppressions(created_at,channel,normalized_value,reason,notes)
 VALUES(NEW.updated_at,NEW.contact_method,NEW.contact_value,'opt_out','Owner status decision'); END;

CREATE TRIGGER record_initial_opt_out AFTER INSERT ON leads WHEN NEW.status='Opted Out' AND NEW.contact_value!='' BEGIN
 INSERT OR IGNORE INTO suppressions(created_at,channel,normalized_value,reason,notes)
 VALUES(NEW.updated_at,NEW.contact_method,NEW.contact_value,'opt_out','Recorded lead status');
END;

CREATE TRIGGER validate_reservation BEFORE INSERT ON automation_actions WHEN NEW.action_type='outreach_dry_run' BEGIN
 SELECT RAISE(ABORT,'Invalid action reservation') WHERE substr(NEW.created_at,1,10)!=date('now')
 OR (SELECT value FROM automation_state WHERE key='mode') IS NOT 'dry_run'
 OR NOT EXISTS(SELECT 1 FROM leads l WHERE NEW.target_ref='lead:'||l.id AND l.status='Qualified'
 AND l.outreach_eligible=1 AND l.id NOT IN unsafe_approvals
 AND NEW.recipient_key=l.contact_method||':'||l.contact_value
 AND NEW.idempotency_key='outreach_dry_run:lead:'||l.id||':'||date('now'))
 OR (SELECT count(*) FROM automation_actions WHERE action_type=NEW.action_type AND created_at>=date('now') AND created_at<date('now','+1 day'))
 >= COALESCE((SELECT CAST(value AS INTEGER) FROM automation_state WHERE key='daily_cap'),0);
END;

-- Exact historical input stays available when an identity conflict prevents a merge.
CREATE TABLE legacy_import_evidence(
 record_json TEXT PRIMARY KEY, imported_at TEXT NOT NULL
);
CREATE INDEX actions_by_target ON automation_actions(target_ref,created_at);

CREATE TRIGGER immutable_action_update BEFORE UPDATE ON automation_actions
BEGIN SELECT RAISE(ABORT,'Action reservations are immutable'); END;
CREATE TRIGGER immutable_action_delete BEFORE DELETE ON automation_actions
BEGIN SELECT RAISE(ABORT,'Action reservations are immutable'); END;
