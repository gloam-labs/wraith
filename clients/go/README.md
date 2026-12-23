# wraith-go

Idiomatic Go client for the [Wraith](https://github.com/Miracle656/wraith)
Soroban token-transfer indexer REST API.

The client is split into one package per resource, all sharing the transport in
the `wraith` package. Amounts are returned as `string` to preserve full i128
precision.

## Install

```bash
go get github.com/Miracle656/wraith/clients/go
```

## Usage

```go
package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net/http"

	"github.com/Miracle656/wraith/clients/go/accounts"
	"github.com/Miracle656/wraith/clients/go/assets"
	"github.com/Miracle656/wraith/clients/go/hostfn"
	"github.com/Miracle656/wraith/clients/go/nfts"
	"github.com/Miracle656/wraith/clients/go/search"
	"github.com/Miracle656/wraith/clients/go/tokens"
	"github.com/Miracle656/wraith/clients/go/transfers"
	"github.com/Miracle656/wraith/clients/go/wraith"
)

func main() {
	const address = "GDWCO35QUYQLGO6P7OLW4BZWNMMGGUWNPLRVPLCBVG7YNVDZKUDIW4KN"
	const contract = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC"

	c := wraith.New("https://wraith.example.com")
	ctx := context.Background()

	// Transfers received by an address.
	tc := transfers.New(c)
	page, err := tc.Incoming(ctx, address, &transfers.ListParams{
		Limit: wraith.IntPtr(100),
	})
	if err != nil {
		log.Fatal(err)
	}
	for _, t := range page.Transfers {
		fmt.Println(t.ContractID, t.Amount, t.EventType)
	}
	// Check whether another page exists before fetching more.
	if page.HasMore && page.NextCursor != nil {
		fmt.Println("next cursor:", *page.NextCursor)
	}

	// Most-active assets.
	ac := assets.New(c)
	pop, err := ac.PopularAssets(ctx, &assets.PopularParams{Window: "24h", By: "volume"})
	if err != nil {
		log.Fatal(err)
	}
	for _, a := range pop.Assets {
		fmt.Println(a.ContractID, a.TransferCount, a.Volume)
	}

	// Search accepts a prefix or a full Stellar address or contract ID.
	hits, err := search.New(c).Search(ctx, address, nil)
	if err != nil {
		log.Fatal(err)
	}
	fmt.Println(hits.Results)

	metadata, err := tokens.New(c).List(ctx, nil)
	if err != nil {
		log.Fatal(err)
	}
	fmt.Println(metadata.Tokens)

	logs, err := hostfn.New(c).Logs(ctx, contract, &hostfn.LogsParams{
		Limit: wraith.IntPtr(10),
	})
	if err != nil {
		log.Fatal(err)
	}
	fmt.Println(logs.Total)

	balances, err := accounts.New(c).Balance(ctx, address)
	if err != nil {
		log.Fatal(err)
	}
	fmt.Println(balances.Note, balances.Balances)

	// Check the shared APIError to distinguish an unindexed NFT from other errors.
	owner, err := nfts.New(c).Owner(ctx, contract, "42")
	var apiErr *wraith.APIError
	switch {
	case errors.As(err, &apiErr) && apiErr.StatusCode == http.StatusNotFound:
		fmt.Println(apiErr.Message)
	case err != nil:
		log.Fatal(err)
	default:
		fmt.Println(owner.Owner)
	}
}
```

`Balance` sums indexed transfers per token. The `DerivedFromLedger` flag and `Note`
describe this window, which starts at the indexer's first ledger. The resulting
balance can differ from the on-chain balance.

## Packages

| Package     | Constructor           | Methods                                      |
| ----------- | --------------------- | -------------------------------------------- |
| `wraith`    | `wraith.New(baseURL)` | Shared transport, `APIError`, options        |
| `transfers` | `transfers.New(c)`    | `Incoming`, `Outgoing`, `ForAddress`, `ByTx` |
| `accounts`  | `accounts.New(c)`     | `Summary`, `Transfers`, `Balance`             |
| `assets`    | `assets.New(c)`       | `PopularAssets`                              |
| `nfts`      | `nfts.New(c)`         | `Transfers`, `Owner`                          |
| `webhooks`  | `webhooks.New(c)`     | `WithSecret`, `List`, `Deliveries`            |
| `status`    | `status.New(c)`       | `Get`                                         |
| `search`    | `search.New(c)`       | `Search`                                      |
| `tokens`    | `tokens.New(c)`       | `List`                                        |
| `hostfn`    | `hostfn.New(c)`       | `Logs`                                        |

Options: `wraith.WithHTTPClient(*http.Client)`, `wraith.WithHeader(k, v)`, and `wraith.WithNetwork(network)`.

## Networks

Wraith stores testnet and mainnet data in the same deployment. You can select the network either globally on the client or per call:

### Default network for a client

Use `wraith.WithNetwork` to set the default network for all requests made through that client:

```go
c := wraith.New("https://wraith.example.com", wraith.WithNetwork("mainnet"))
```

Valid values are `"testnet"` and `"mainnet"` (case-insensitive). Supplying an unknown network name is rejected client-side with a clear validation error before any HTTP request is sent.

### Per-call override

Every resource params struct has an optional `Network` field (`string`). When set, it overrides the client's default for that specific call by sending the `network` query parameter:

```go
// Read testnet on a client configured for mainnet:
page, err := tc.Incoming(ctx, address, &transfers.ListParams{
	Network: "testnet",
	Limit:   wraith.IntPtr(50),
})
```

### Breaking changes

To support per-call network selection and filtering:
- `accounts.Client.Summary(ctx, address, params *accounts.SummaryParams)` now takes an optional `*accounts.SummaryParams` containing `ContractID` and `Network`. Pass `nil` to preserve previous behaviour.
- `status.Client.Get(ctx, params *status.GetParams)` now takes an optional `*status.GetParams` containing `Network`. Pass `nil` to preserve previous behaviour.

## Coverage

What the Go client reaches today, against the whole API. `✅` the group in full,
`◐` part of it, `—` none of it. Know this before installing: a gap here means
hand-rolling `net/http` against a documented route.

| Group                | Go    | Gap                                                              |
| -------------------- | :---: | ---------------------------------------------------------------- |
| Transfers            | ✅    |                                                                   |
| Accounts             | ✅    |                                                                   |
| Windowed summary     | —     | `GET /summary/{address}` uncovered                                |
| Assets               | ✅    |                                                                   |
| NFTs                 | ✅    |                                                                   |
| Status               | ✅    |                                                                   |
| Token directory      | ✅    |                                                                   |
| Host-fn logs         | ✅    |                                                                   |
| Webhooks             | ◐     | `List`, `Deliveries` only — no `POST /webhooks`, no delete         |
| Search               | ✅    |                                                                   |
| Candles, fees, offramp, NGN rails | — | #308                                                     |
| Exports, ops, liveness, bot and provider callbacks, GraphQL | — | deliberate               |

The full table — every client, and why each gap is open or deliberate — is
[docs/client-coverage.md](../../docs/client-coverage.md). Change this row and
that row in the same PR.

One per-client gap sits outside that table because it is about how the calls
behave, not which routes exist: the client drops the API's error code (#410). (Network
selection and summary filtering are implemented; see [Networks](#networks)).

## Development

```bash
cd clients/go
go test ./... -cover
go vet ./...
gofmt -l .
```
