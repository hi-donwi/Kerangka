# Kerangka Go SDK

Specification Version: 0.1
Status: Scaffolding / Draft
License: Apache-2.0

## Overview

The Kerangka Go SDK provides high-performance, idiomatic Go bindings for executing Kerangka models, implementing runtime ports (`Store`, `Bus`, `Cache`), and running pure state transitions.

## Packages

- `pkg/kir`: Intermediate Representation document loader.
- `pkg/ports`: Standard runtime port interfaces for persistence, caching, and event buses.
- `pkg/engine`: Pure in-memory reference execution engine without direct I/O dependencies.
- `pkg/server`: Standard `net/http` REST adapter and server handler with RFC 9457 error support.

## What this engine does not do yet

The expression evaluator covers the comparisons and boolean connectives a guard is written
in (`==`, `!=`, `<`, `<=`, `>`, `>=`, `&&`, `||`, `!`, and field binds). Anything outside that
subset is refused rather than skipped, because skipping would grant what the model forbids
(ADR-0008, ADR-0044):

| Model declares | This SDK |
|---|---|
| A transition guard in the comparison subset | Evaluated. False is `GUARD_FAILED` (422), not a skipped check |
| A transition guard outside that subset (`today()`, `sum`, a call) | `GUARD_UNSUPPORTED`; the server answers 501 |
| A role-map permission with a condition (`"billing": "status == 'draft'"`) | 501 for that caller; roles mapped to `true` and role lists are enforced |
| A `readFilter` | Reads of that entity answer 501 |
| A computed field with an expression it does not compute | Left empty; a value the caller sends for it is ignored |

Run models that need the rest through the reference engine (`kerangka serve`) until it lands.

## Tenants and custom stores

A tenant-scoped entity is served only in the tenant of `X-Tenant-ID`; without one the answer is
`403 TENANT_REQUIRED`. A custom `ports.StorePort` receives that tenant with every call and must keep
tenants apart. The server checks it: a record that does not carry the caller's tenant is not served.
Return `ports.ErrNotFound` and `ports.ErrNotUnique` where they apply; any other error is logged and
answered as `500` without its text.

## Usage

```go
package main

import (
    "fmt"
    "github.com/hi-donwi/kerangka/sdk/go/pkg/kir"
    "github.com/hi-donwi/kerangka/sdk/go/pkg/engine"
)

func main() {
    doc, err := kir.LoadFile("app.kir.json")
    if err != nil {
        panic(err)
    }

    eng := engine.New(doc)
    fmt.Println("Loaded Kerangka app:", doc.App)
}
```
