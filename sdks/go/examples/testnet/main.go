// Testnet example for the generated Go SDK. It compiles in CI; it needs a
// real Transport implementation to run against testnet (see sdks/go/README.md).
package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"os"
	"time"

	"github.com/Neziahtech/streampay/sdks/go/streampay"
)

// testnetTransport is a placeholder. Plug a Soroban RPC client in here; the
// generated clients only need Call(ctx, contractID, function, args).
type testnetTransport struct{}

func (testnetTransport) Call(ctx context.Context, contractID, function string, args []streampay.ScVal) (streampay.ScVal, error) {
	return streampay.ScVal{}, errors.New("connect a Soroban RPC transport to run this example")
}

func main() {
	coreID := os.Getenv("STREAMPAY_CORE_CONTRACT_ID")
	if coreID == "" {
		coreID = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4"
	}
	adminID := os.Getenv("STREAMPAY_ADMIN_CONTRACT_ID")
	if adminID == "" {
		adminID = coreID
	}
	client := streampay.NewClient(coreID, adminID, testnetTransport{})

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// Read: stream 1 from the core contract.
	stream, err := client.Core.GetStream(ctx, streampay.GetStreamRequest{StreamID: 1})
	if err != nil {
		log.Printf("get_stream (expected until a transport is wired): %v", err)
		return
	}
	fmt.Printf("stream 1: deposit=%s status=%s\n", stream.Deposit.String(), stream.Status)

	// Create / withdraw method shapes (compile-checked):
	//   _, err := client.Core.CreateStream(ctx, streampay.CreateStreamRequest{
	//       Sender: sender, Recipient: recipient, Token: token,
	//       DepositAmount: big.NewInt(1_000_000_000), StartTime: start, EndTime: end, Cancelable: true,
	//   })
	//   _, err = client.Core.Withdraw(ctx, streampay.WithdrawRequest{StreamID: 1, Amount: big.NewInt(1)})
}
