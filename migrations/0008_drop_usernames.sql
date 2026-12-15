-- A username is an attribute of the guest ID record, not a separate
-- entity: drop the mapping table and resolve via guests.username.
DROP TABLE IF EXISTS usernames;
