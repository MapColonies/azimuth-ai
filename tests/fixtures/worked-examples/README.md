# Synthetic Worked examples

`synthetic-worked-examples.jsonl` is made up for the tests. Nothing in it is a real support question, fix, person or credential
(the "token" in `synthetic-credential` is a fake value on purpose). It pairs with `tests/fixtures/corpus.json` and holds two examples
that are ingested and one of each kind the ingestion rejects: not reviewed, credential, unknown page, unknown heading, malformed and a
duplicate id.

Real Worked examples are private (real support questions): they live outside every git work tree, see the README of the repository.
