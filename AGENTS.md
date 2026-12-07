# Studio Worker development

Read CORE_INVARIANTS.md before changing protected modules. Use its entry points and regression gates. Routine feature work must preserve owner decisions and database-enforced transitions. Escalate proposed changes to those guarantees for architectural review. Use wrangler.local.json for development and the disposable runner for integration tests. Production migrations, provider activation, and deployment require separate owner authorization.
