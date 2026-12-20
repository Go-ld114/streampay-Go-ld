package streampay

import (
	"context"
	"errors"
	"fmt"
	"math/big"
)

// Transport is the single RPC seam of the generated clients. Implementations
// send a contract call to the given contract id and return the simulated /
// decoded result ScVal. The generated CoreClient and AdminClient pass their
// own contract id, so method names alone never decide routing.
//
// Context cancellation and deadlines must be propagated by the transport; the
// generated methods pass ctx straight through and never panic on an RPC error.
type Transport interface {
	Call(ctx context.Context, contractID string, function string, args []ScVal) (ScVal, error)
}

// CoreClient talks to the core streaming-payments contract.
type CoreClient struct {
	ContractID string
	Transport  Transport
}

// AdminClient talks to the stream-admin contract.
type AdminClient struct {
	ContractID string
	Transport  Transport
}

// Client bundles both post-split clients.
type Client struct {
	Core  *CoreClient
	Admin *AdminClient
}

// NewClient builds a Client with explicit core and admin contract ids.
func NewClient(coreContractID, adminContractID string, transport Transport) *Client {
	return &Client{
		Core:  &CoreClient{ContractID: coreContractID, Transport: transport},
		Admin: &AdminClient{ContractID: adminContractID, Transport: transport},
	}
}

func (c *CoreClient) call(ctx context.Context, function string, args []ScVal) (ScVal, error) {
	if c == nil || c.Transport == nil {
		return ScVal{}, errors.New("streampay: core client has no transport")
	}
	return c.Transport.Call(ctx, c.ContractID, function, args)
}

func (c *AdminClient) call(ctx context.Context, function string, args []ScVal) (ScVal, error) {
	if c == nil || c.Transport == nil {
		return ScVal{}, errors.New("streampay: admin client has no transport")
	}
	return c.Transport.Call(ctx, c.ContractID, function, args)
}

// ContractError is a known StreamPay contract error code mapped to its
// canonical catalog name (frontend/lib/errors.ts).
type ContractError struct {
	Code uint32
	Name string
}

func (e *ContractError) Error() string {
	return fmt.Sprintf("streampay: contract error %s (%d)", e.Name, e.Code)
}

// UnknownContractError is a forward-compatible error for a code the generated
// client does not know yet. It is returned instead of panicking, so a newer
// contract error never crashes an older Go client.
type UnknownContractError struct{ Code uint32 }

func (e *UnknownContractError) Error() string {
	return fmt.Sprintf("streampay: unknown contract error (%d)", e.Code)
}

func contractErrorFromCode(code uint32) error {
	if name, ok := errorName(code); ok {
		return &ContractError{Code: code, Name: name}
	}
	return &UnknownContractError{Code: code}
}

func errorFromScVal(v ScVal) error {
	if v.Kind == "error" {
		return contractErrorFromCode(v.Code)
	}
	return nil
}

// Result is a decoded contract Result<T, StreamError> value (for example each
// entry of create_streams_batch).
type Result[T any] struct {
	Ok  T
	Err error
}

// ---------------------------------------------------------------------------
// Decoding helpers used by generated code
// ---------------------------------------------------------------------------

func decodeBool(v ScVal) (bool, error) {
	if v.Kind != "bool" {
		return false, fmt.Errorf("streampay: expected bool, got %s", v.Kind)
	}
	return v.Bool, nil
}

func decodeU32(v ScVal) (uint32, error) {
	if v.Kind != "u32" {
		return 0, fmt.Errorf("streampay: expected u32, got %s", v.Kind)
	}
	n, err := v.Uint64()
	return uint32(n), err
}

func decodeI32(v ScVal) (int32, error) {
	if v.Kind != "i32" {
		return 0, fmt.Errorf("streampay: expected i32, got %s", v.Kind)
	}
	n, err := v.Int64()
	return int32(n), err
}

func decodeU64(v ScVal) (uint64, error) {
	if v.Kind != "u64" && v.Kind != "u32" {
		return 0, fmt.Errorf("streampay: expected u64, got %s", v.Kind)
	}
	return v.Uint64()
}

func decodeI128(v ScVal) (*big.Int, error) {
	switch v.Kind {
	case "i128", "i64", "u64", "i32", "u32":
		if v.Int == nil {
			return big.NewInt(0), nil
		}
		return new(big.Int).Set(v.Int), nil
	default:
		return nil, fmt.Errorf("streampay: expected i128, got %s", v.Kind)
	}
}

func decodeU128(v ScVal) (*big.Int, error) {
	if v.Kind != "u128" && v.Kind != "u64" && v.Kind != "u32" {
		return nil, fmt.Errorf("streampay: expected u128, got %s", v.Kind)
	}
	if v.Int == nil {
		return big.NewInt(0), nil
	}
	return new(big.Int).Set(v.Int), nil
}

func decodeString(v ScVal) (string, error) {
	if v.Kind != "string" && v.Kind != "symbol" {
		return "", fmt.Errorf("streampay: expected string, got %s", v.Kind)
	}
	return v.Str, nil
}

func decodeSymbol(v ScVal) (string, error) {
	if v.Kind != "symbol" && v.Kind != "string" {
		return "", fmt.Errorf("streampay: expected symbol, got %s", v.Kind)
	}
	return v.Str, nil
}

func decodeAddress(v ScVal) (string, error) {
	if v.Kind != "address" {
		return "", fmt.Errorf("streampay: expected address, got %s", v.Kind)
	}
	return v.Address, nil
}

func decodeBytes32(v ScVal) ([32]byte, error) {
	var out [32]byte
	if v.Kind != "bytes" || len(v.Bytes) != 32 {
		return out, fmt.Errorf("streampay: expected bytes32, got %s (%d bytes)", v.Kind, len(v.Bytes))
	}
	copy(out[:], v.Bytes)
	return out, nil
}

func decodeBytes64(v ScVal) ([64]byte, error) {
	var out [64]byte
	if v.Kind != "bytes" || len(v.Bytes) != 64 {
		return out, fmt.Errorf("streampay: expected bytes64, got %s (%d bytes)", v.Kind, len(v.Bytes))
	}
	copy(out[:], v.Bytes)
	return out, nil
}

func decodeVoid(v ScVal) error {
	if v.Kind != "void" {
		return fmt.Errorf("streampay: expected void, got %s", v.Kind)
	}
	return nil
}

func decodeVec[T any](v ScVal, elem func(ScVal) (T, error)) ([]T, error) {
	if v.Kind != "vec" {
		return nil, fmt.Errorf("streampay: expected vec, got %s", v.Kind)
	}
	out := make([]T, len(v.Vec))
	for i, item := range v.Vec {
		val, err := elem(item)
		if err != nil {
			return nil, fmt.Errorf("vec[%d]: %w", i, err)
		}
		out[i] = val
	}
	return out, nil
}

// decodeOption follows Soroban's Option encoding: void means absent.
func decodeOption[T any](v ScVal, elem func(ScVal) (T, error)) (*T, error) {
	if v.Kind == "void" {
		return nil, nil
	}
	val, err := elem(v)
	if err != nil {
		return nil, err
	}
	return &val, nil
}

func decodeResult[T any](v ScVal, elem func(ScVal) (T, error)) (Result[T], error) {
	if err := errorFromScVal(v); err != nil {
		return Result[T]{Err: err}, nil
	}
	val, err := elem(v)
	if err != nil {
		return Result[T]{}, err
	}
	return Result[T]{Ok: val}, nil
}

// Tuple2..Tuple4 represent non-void tuple results from contract functions.
type Tuple2[A, B any] struct {
	First  A
	Second B
}

type Tuple3[A, B, C any] struct {
	First  A
	Second B
	Third  C
}

type Tuple4[A, B, C, D any] struct {
	First  A
	Second B
	Third  C
	Fourth D
}

func tupleItems(v ScVal, arity int) ([]ScVal, error) {
	if v.Kind != "vec" || len(v.Vec) != arity {
		return nil, fmt.Errorf("streampay: expected tuple of %d, got %s (%d items)", arity, v.Kind, len(v.Vec))
	}
	return v.Vec, nil
}

func decodeTuple2[A, B any](v ScVal, decodeA func(ScVal) (A, error), decodeB func(ScVal) (B, error)) (Tuple2[A, B], error) {
	var out Tuple2[A, B]
	items, err := tupleItems(v, 2)
	if err != nil {
		return out, err
	}
	if out.First, err = decodeA(items[0]); err != nil {
		return Tuple2[A, B]{}, fmt.Errorf("tuple[0]: %w", err)
	}
	if out.Second, err = decodeB(items[1]); err != nil {
		return Tuple2[A, B]{}, fmt.Errorf("tuple[1]: %w", err)
	}
	return out, nil
}

func decodeTuple3[A, B, C any](v ScVal, decodeA func(ScVal) (A, error), decodeB func(ScVal) (B, error), decodeC func(ScVal) (C, error)) (Tuple3[A, B, C], error) {
	var out Tuple3[A, B, C]
	items, err := tupleItems(v, 3)
	if err != nil {
		return out, err
	}
	if out.First, err = decodeA(items[0]); err != nil {
		return Tuple3[A, B, C]{}, fmt.Errorf("tuple[0]: %w", err)
	}
	if out.Second, err = decodeB(items[1]); err != nil {
		return Tuple3[A, B, C]{}, fmt.Errorf("tuple[1]: %w", err)
	}
	if out.Third, err = decodeC(items[2]); err != nil {
		return Tuple3[A, B, C]{}, fmt.Errorf("tuple[2]: %w", err)
	}
	return out, nil
}

func decodeTuple4[A, B, C, D any](v ScVal, decodeA func(ScVal) (A, error), decodeB func(ScVal) (B, error), decodeC func(ScVal) (C, error), decodeD func(ScVal) (D, error)) (Tuple4[A, B, C, D], error) {
	var out Tuple4[A, B, C, D]
	items, err := tupleItems(v, 4)
	if err != nil {
		return out, err
	}
	if out.First, err = decodeA(items[0]); err != nil {
		return Tuple4[A, B, C, D]{}, fmt.Errorf("tuple[0]: %w", err)
	}
	if out.Second, err = decodeB(items[1]); err != nil {
		return Tuple4[A, B, C, D]{}, fmt.Errorf("tuple[1]: %w", err)
	}
	if out.Third, err = decodeC(items[2]); err != nil {
		return Tuple4[A, B, C, D]{}, fmt.Errorf("tuple[2]: %w", err)
	}
	if out.Fourth, err = decodeD(items[3]); err != nil {
		return Tuple4[A, B, C, D]{}, fmt.Errorf("tuple[3]: %w", err)
	}
	return out, nil
}

func structFields(v ScVal, context string) (map[string]ScVal, error) {
	if v.Kind != "map" {
		return nil, fmt.Errorf("streampay: %s: expected struct map, got %s", context, v.Kind)
	}
	fields := make(map[string]ScVal, len(v.Map))
	for _, entry := range v.Map {
		if entry.Key.Kind != "symbol" {
			return nil, fmt.Errorf("streampay: %s: struct map keys must be symbols", context)
		}
		fields[entry.Key.Str] = entry.Val
	}
	return fields, nil
}

func missingField(context, field string) error {
	return fmt.Errorf("streampay: %s: missing field %q", context, field)
}

// ---------------------------------------------------------------------------
// Encoding helpers used by generated code
// ---------------------------------------------------------------------------

func encodeBool(v bool) (ScVal, error)      { return boolScVal(v), nil }
func encodeU32(v uint32) (ScVal, error)     { return u32ScVal(v), nil }
func encodeI32(v int32) (ScVal, error)      { return i32ScVal(v), nil }
func encodeU64(v uint64) (ScVal, error)     { return u64ScVal(v), nil }
func encodeString(v string) (ScVal, error)  { return stringScVal(v), nil }
func encodeSymbol(v string) (ScVal, error)  { return symbolScVal(v), nil }
func encodeAddress(v string) (ScVal, error) { return addressScVal(v) }
func encodeBytes32(v [32]byte) (ScVal, error) {
	return bytesScVal(v[:]), nil
}
func encodeBytes64(v [64]byte) (ScVal, error) {
	return bytesScVal(v[:]), nil
}
func encodeVoid() (ScVal, error) { return voidScVal(), nil }

func encodeI128(v *big.Int) (ScVal, error) {
	if v == nil {
		return ScVal{}, errors.New("streampay: i128 value is nil")
	}
	b, err := padded16(v, true)
	if err != nil {
		return ScVal{}, err
	}
	out := make([]byte, 16)
	copy(out, b)
	return ScVal{Kind: "i128", Int: new(big.Int).Set(v)}, nil
}

func encodeU128(v *big.Int) (ScVal, error) {
	if v == nil {
		return ScVal{}, errors.New("streampay: u128 value is nil")
	}
	if _, err := padded16(v, false); err != nil {
		return ScVal{}, err
	}
	return ScVal{Kind: "u128", Int: new(big.Int).Set(v)}, nil
}

func encodeVec[T any](items []T, enc func(T) (ScVal, error)) (ScVal, error) {
	out := make([]ScVal, len(items))
	for i, item := range items {
		val, err := enc(item)
		if err != nil {
			return ScVal{}, fmt.Errorf("vec[%d]: %w", i, err)
		}
		out[i] = val
	}
	return vecScVal(out), nil
}

func encodeOption[T any](v *T, enc func(T) (ScVal, error)) (ScVal, error) {
	if v == nil {
		return voidScVal(), nil
	}
	return enc(*v)
}

func encodeTuple2[A, B any](a A, b B, encA func(A) (ScVal, error), encB func(B) (ScVal, error)) (ScVal, error) {
	va, err := encA(a)
	if err != nil {
		return ScVal{}, fmt.Errorf("tuple[0]: %w", err)
	}
	vb, err := encB(b)
	if err != nil {
		return ScVal{}, fmt.Errorf("tuple[1]: %w", err)
	}
	return vecScVal([]ScVal{va, vb}), nil
}

func encodeTuple3[A, B, C any](a A, b B, c C, encA func(A) (ScVal, error), encB func(B) (ScVal, error), encC func(C) (ScVal, error)) (ScVal, error) {
	va, err := encA(a)
	if err != nil {
		return ScVal{}, fmt.Errorf("tuple[0]: %w", err)
	}
	vb, err := encB(b)
	if err != nil {
		return ScVal{}, fmt.Errorf("tuple[1]: %w", err)
	}
	vc, err := encC(c)
	if err != nil {
		return ScVal{}, fmt.Errorf("tuple[2]: %w", err)
	}
	return vecScVal([]ScVal{va, vb, vc}), nil
}

func encodeTuple4[A, B, C, D any](a A, b B, c C, d D, encA func(A) (ScVal, error), encB func(B) (ScVal, error), encC func(C) (ScVal, error), encD func(D) (ScVal, error)) (ScVal, error) {
	va, err := encA(a)
	if err != nil {
		return ScVal{}, fmt.Errorf("tuple[0]: %w", err)
	}
	vb, err := encB(b)
	if err != nil {
		return ScVal{}, fmt.Errorf("tuple[1]: %w", err)
	}
	vc, err := encC(c)
	if err != nil {
		return ScVal{}, fmt.Errorf("tuple[2]: %w", err)
	}
	vd, err := encD(d)
	if err != nil {
		return ScVal{}, fmt.Errorf("tuple[3]: %w", err)
	}
	return vecScVal([]ScVal{va, vb, vc, vd}), nil
}
