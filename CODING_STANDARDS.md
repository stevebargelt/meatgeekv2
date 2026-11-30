# Coding standards

The judgement calls a reviewer checks on every pull request. Each comes from a bug class the review agent kept
finding after CI was green. Mechanical rules live in lint, tests and CI, not here.

## Stored shapes and cooks in flight

A change to what a stored document holds (a cook, a device, a user) says what happens to documents written before
it and to cooks running when it deploys, and a test pins that path. Dev data is disposable, so "old documents are
ignored" is a fine answer; an unstated one is the bug.

## Clear, then set again

Every value a user can clear and set again (a target, a range, a Milestone) keeps its state across that round trip:
reached flags, watermarks, what has already been notified. A test clears it, sets it again, and checks a second
reach behaves as the domain says.

## Claims match the code

Every claim in the OpenAPI spec, the docs and the pull request body is true of the code in the diff: limits match
the validator, "trimmed" means the code trims, a documented job or step exists. Read each claim against the code,
not against the issue.

## Fakes mirror the API

A test fake or stub (the acceptance runner's fake server, web-e2e fakes, iOS `StubCooks`) applies the same
normalisation and validation as the API route it stands in for, and says which route in a comment, so a client test
cannot pass against behaviour the API does not have.

## Temperatures carry their unit

A temperature shown to a person uses the Device's unit; a stored or wire temperature is the unit its schema names.
No code assumes °F.
