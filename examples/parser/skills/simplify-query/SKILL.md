---
name: simplify-query
description: Simplify JavaScript code that parses form queries. Skip this skill for dependency questions. Answer them directly.
when_to_use: >-
  Invoke for “Clean up this query parser.”
  Skip this skill for “Which package reads the query?” Answer directly.
---

Find the filter and ordering rules in the current parser.
For a form query, read the [decoding rules](references/forms.md).
Use the Node.js URL API for decoding. Keep the project rules in the module.
Compare the old and new results for repeated and encoded fields.

For a dependency question, answer from the source and leave it unchanged.
