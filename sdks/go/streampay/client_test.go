package streampay

import (
	"context"
	"errors"
	"math/big"
	"testing"
)

type recordingTransport struct {
	contractID string
	function   string
	args       []ScVal
	result     ScVal
	err        error
	block      bool
	calls      int
}

func (r *recordingTransport) Call(ctx context.Context, contractID, function string, args []ScVal) (ScVal, error) {
	r.calls++
	r.contractID = contractID
	r.function = function
	r.args = args
	if r.block {
		<-ctx.Done()
		return ScVal{}, ctx.Err()
	}
	return r.result, r.err
}

var (
	coreID  = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4"
	adminID = strkeyEncode(versionContract, append([]byte{9}, make([]byte, 31)...))
)

func TestCoreAndAdminClientsRouteByContractID(t *testing.T) {
	transport := &recordingTransport{}
	client := NewClient(coreID, adminID, transport)

	// Core get_stream -> Stream map with a 128-bit deposit.
	deposit := new(big.Int)
	deposit.SetString("340282366920938463463374607431768211", 10)
	transport.result = mapScVal([]ScValEntry{
		{Key: symbolScVal("id"), Val: u64ScVal(1)},
		{Key: symbolScVal("sender"), Val: ScVal{Kind: "address", Address: coreID}},
		{Key: symbolScVal("recipient"), Val: ScVal{Kind: "address", Address: adminID}},
		{Key: symbolScVal("token"), Val: ScVal{Kind: "address", Address: coreID}},
		{Key: symbolScVal("deposit"), Val: ScVal{Kind: "i128", Int: deposit}},
		{Key: symbolScVal("withdrawn"), Val: ScVal{Kind: "i128", Int: big.NewInt(0)}},
		{Key: symbolScVal("start_time"), Val: u64ScVal(0)},
		{Key: symbolScVal("end_time"), Val: u64ScVal(1000)},
		{Key: symbolScVal("cancelable"), Val: boolScVal(false)},
		{Key: symbolScVal("status"), Val: vecScVal([]ScVal{symbolScVal("Active")})},
		{Key: symbolScVal("use_oracle"), Val: boolScVal(false)},
	})
	stream, err := client.Core.GetStream(context.Background(), GetStreamRequest{StreamID: 1})
	if err != nil {
		t.Fatalf("GetStream: %v", err)
	}
	if transport.contractID != coreID || transport.function != "get_stream" {
		t.Fatalf("routed to %s.%s, want core get_stream", transport.contractID, transport.function)
	}
	if stream.Deposit.Cmp(deposit) != 0 {
		t.Fatalf("deposit %s != %s", stream.Deposit.String(), deposit.String())
	}
	if stream.Status != StreamStatusActive {
		t.Fatalf("status = %q", stream.Status)
	}
	if len(transport.args) != 1 || transport.args[0].Kind != "u64" {
		t.Fatalf("unexpected get_stream args: %#v", transport.args)
	}

	// Admin read uses the admin contract id.
	transport.result = boolScVal(true)
	initialized, err := client.Admin.GovernanceIsInitialized(context.Background(), GovernanceIsInitializedRequest{})
	if err != nil {
		t.Fatalf("GovernanceIsInitialized: %v", err)
	}
	if !initialized {
		t.Fatal("expected true")
	}
	if transport.contractID != adminID || transport.function != "governance_is_initialized" {
		t.Fatalf("routed to %s.%s, want admin governance_is_initialized", transport.contractID, transport.function)
	}
}

func TestCreateStreamEncodesBigIntWithoutFloatLoss(t *testing.T) {
	transport := &recordingTransport{result: u64ScVal(42)}
	client := NewClient(coreID, adminID, transport)
	deposit := new(big.Int)
	if _, ok := deposit.SetString("170141183460469231731687303715884105727", 10); !ok {
		t.Fatal("bad test literal")
	}
	id, err := client.Core.CreateStream(context.Background(), CreateStreamRequest{
		Sender:        coreID,
		Recipient:     adminID,
		Token:         coreID,
		DepositAmount: deposit,
		StartTime:     1,
		EndTime:       2,
		Cancelable:    true,
	})
	if err != nil {
		t.Fatalf("CreateStream: %v", err)
	}
	if id != 42 {
		t.Fatalf("stream id = %d", id)
	}
	if len(transport.args) != 7 {
		t.Fatalf("expected 7 args, got %d", len(transport.args))
	}
	raw, err := EncodeScVal(transport.args[3])
	if err != nil {
		t.Fatalf("encode i128: %v", err)
	}
	decoded, err := ReadScVal(raw)
	if err != nil {
		t.Fatalf("decode i128: %v", err)
	}
	roundTrip, err := decodeI128(decoded)
	if err != nil {
		t.Fatalf("decodeI128: %v", err)
	}
	if roundTrip.Cmp(deposit) != 0 {
		t.Fatalf("i128 round trip %s != %s", roundTrip.String(), deposit.String())
	}
}

func TestContractErrorsAreTypedAndForwardCompatible(t *testing.T) {
	transport := &recordingTransport{result: ScVal{Kind: "error", Code: 5}}
	client := NewClient(coreID, adminID, transport)
	_, err := client.Core.GetStream(context.Background(), GetStreamRequest{StreamID: 1})
	var contractErr *ContractError
	if !errors.As(err, &contractErr) {
		t.Fatalf("expected *ContractError, got %T %v", err, err)
	}
	if contractErr.Code != 5 || contractErr.Name != "StreamNotActive" {
		t.Fatalf("unexpected contract error %#v", contractErr)
	}

	// Unknown/newer code maps to a forward-compatible error, never a panic.
	transport.result = ScVal{Kind: "error", Code: 999999}
	_, err = client.Core.GetStream(context.Background(), GetStreamRequest{StreamID: 1})
	var unknownErr *UnknownContractError
	if !errors.As(err, &unknownErr) {
		t.Fatalf("expected *UnknownContractError, got %T %v", err, err)
	}
	if unknownErr.Code != 999999 {
		t.Fatalf("unknown code = %d", unknownErr.Code)
	}
	if _, ok := ErrorName(999999); ok {
		t.Fatal("999999 should not be a known error")
	}
}

func TestContextCancellationPropagates(t *testing.T) {
	transport := &recordingTransport{block: true}
	client := NewClient(coreID, adminID, transport)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, err := client.Core.GetStream(ctx, GetStreamRequest{StreamID: 1})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled, got %v", err)
	}
}

func TestRPCErrorPropagatesWithoutPanic(t *testing.T) {
	transport := &recordingTransport{err: errors.New("rpc unavailable")}
	client := NewClient(coreID, adminID, transport)
	_, err := client.Core.GetStream(context.Background(), GetStreamRequest{StreamID: 1})
	if err == nil || err.Error() != "rpc unavailable" {
		t.Fatalf("expected rpc error, got %v", err)
	}
}
