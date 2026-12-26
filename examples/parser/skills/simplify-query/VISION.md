# simplify-query

## Vision

Node.js maintainers can simplify a form query parser and keep its results.

## Problem

A shorter parser can lose repeated values or change their order.

## Principles

Keep the project rules in the project. Let Node.js decode the query.
Do only the work in scope that the user requests. Resolve a new responsibility
or a conflict with the user before you proceed.

## Scope

### In scope

Replace manual form parsing in the requested module.

### Out of scope

The agent answers dependency questions directly. The project owner sets the filter rules.

## Success criteria

The new parser keeps the decoded values in order. Other files stay unchanged.
