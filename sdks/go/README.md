# StreamPay Go SDK

Generated Go client for the post-split StreamPay contracts: the **core**
streaming-payments contract and the **stream-admin** contract. The generated
file comes from `sdks/spec/streampay.spec.json` via
`sdks/generator/emit_go.py`; never edit it by hand.

```bash
# In a consumer module (path only until a release process publishes it):
go get github.com/Neziahtech/streampay/sdks/go@<tag-or-commit>
```

The SDK has **no third-party runtime dependency**. Transport, XDR and error
mapping are hand-written in `streampay/runtime.go` and `streampay/xdr.go`.

## Quickstart

```go
package main

import (
    "context"
    "fmt"
    "math/big"

    "github.com/Neziahtech/streampay/sdks/go/streampay"
)

func main() {
    client := streampay.NewClient(coreContractID, adminContractID, transport)
    ctx := context.Background()

    // Read
    stream, err := client.Core.GetStream(ctx, streampay.GetStreamRequest{StreamID: 1})
    if err != nil { panic(err) }
    fmt.Println(stream.Deposit.String(), stream.Status)

    // Create (amount in smallest units; *big.Int, never float)
    id, err := client.Core.CreateStream(ctx, streampay.CreateStreamRequest{
        Sender: coreContractID, Recipient: recipient, Token: usdc,
        DepositAmount: big.NewInt(1_000_000_000), StartTime: start, EndTime: end, Cancelable: true,
    })

    // Withdraw
    _, err = client.Core.Withdraw(ctx, streampay.WithdrawRequest{
        StreamID: id, Amount: big.NewInt(1),
    })
}
```

`transport` implements one method:

```go
type Transport interface {
    Call(ctx context.Context, contractID, function string, args []streampay.ScVal) (streampay.ScVal, error)
}
```

The generated methods pass `ctx` straight through, so context cancellation and
RPC deadlines propagate. RPC errors are returned as-is; nothing panics on RPC
failure.

## Core + admin routing

`CoreClient` methods always call the core contract id; `AdminClient` methods
always call the admin contract id. Shared method names (for example
`get_condition`, `get_dispute`, `sender_history`) exist on both clients and
route by the client they are called on, never by name alone.

## Amounts: big-int / string strategy

- On-chain `i128` / `u128` values map to `*big.Int` (never `float64`, never
  `int64`). Values above `int64` round-trip exactly; `encodeI128` /
  `encodeU128` enforce the 128-bit range.
- `u32`/`i32` map to `uint32`/`int32`, `u64` to `uint64`.
- JSON/CSV reports and the shared conformance vectors represent integers as
  decimal strings; parse them with `big.Int.SetString(s, 10)`.

## Errors

Every operation returns either a typed result or an `error`:

- Known contract codes map to `*streampay.ContractError{Code, Name}` using the
  canonical catalog (`frontend/lib/errors.ts` / `docs/errors.md`). Constants
  such as `streampay.ErrStreamNotActive` are generated as `StreamErrorCode`.
- An unknown/newer contract code maps to `*streampay.UnknownContractError{Code}`
  and never panics.
- For `create_streams_batch` (per-entry results), each entry is a
  `streampay.Result[T]{Ok, Err}`; a failed entry carries `Err` and no panic.

## Testing and conformance

```bash
cd sdks/go
go vet ./...
go test ./...       # unit tests + every sdks/vectors/*.json
go build ./...      # includes examples/testnet
```

`streampay/conformance_test.go` decodes every shared vector with the Go
runtime, compares it with the recorded canonical payload, checks the generated
spec fingerprint and exercises the generated typed result decoder for each
vector. The testnet example in `examples/testnet` compiles in CI; it needs a
real `Transport` to run.

Generator tests live in `sdks/generator/test_emit_go.py`, and
`python3 sdks/generator/generate.py --check` fails if the spec changes without
regenerating `sdks/go/streampay/generated.go` (or any other SDK output).

## Publishing

Not published to pkg.go.dev yet. When the maintainers decide to release, tag a
module version (`sdks/go/v0.x.y`) and run `go list -m` / `go mod tidy` from a
clean checkout; the module path is already
`github.com/Neziahtech/streampay/sdks/go`.
