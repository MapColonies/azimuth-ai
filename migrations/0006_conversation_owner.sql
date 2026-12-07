-- Conversations belong to one client (MAPCO-12505): 'widget' for the portal widget, 'a2a:key-<hash prefix>' for an A2A client (the
-- id derived from its API key). A conversation id presented by another owner is treated as unknown, so no client can continue, or
-- read the history of, another client's conversation. Existing conversations were all started by the widget.
ALTER TABLE conversations ADD COLUMN owner text NOT NULL DEFAULT 'widget';
