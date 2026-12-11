# ADR-0023: CloudEvents Envelope for Domain Events

- **Date:** 2026-09-27
- **Status:** Accepted
- **Deciders:** The Kerangka Authors
- **Project:** kerangka

## Context

Custom event formats create friction when integrating with modern enterprise brokers, serverless platforms, and cloud streaming architectures.

## Decision

All domain events emitted by Kerangka aggregates are packaged in the CloudEvents envelope (CNCF standard), carrying event ID, source, type, timestamp, and schema version metadata.

## Consequences

### Positive
- Direct interoperability with Kafka, NATS, AWS EventBridge, Google Cloud Eventarc, and Knative without envelope translation.

### Negative
- Adds minor metadata envelope overhead to event payloads.

### Neutral
- Event payloads adhere to JSON Schema defined in the context exports.

## Alternatives Considered

| Option | Why rejected |
|---|---|
| Proprietary Kerangka event wrapper | Forces every enterprise consumer to write custom event adapters. |

## Follow-up

The decision is recorded in [PLAN.md §22](../../PLAN.md). Conformance coverage and native
engine support are cross-ADR release criteria tracked centrally in [PLAN.md §§11, 14, and
19](../../PLAN.md), not separate tasks repeated on each decision record.
