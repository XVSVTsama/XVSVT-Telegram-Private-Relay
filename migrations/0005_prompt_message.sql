-- Remember the verification prompt message so it can be withdrawn
-- once the guest passes Turnstile verification.
ALTER TABLE turnstile_challenges ADD COLUMN prompt_message_id INTEGER;
