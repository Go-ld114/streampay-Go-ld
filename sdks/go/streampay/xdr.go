// Package streampay is the generated-go StreamPay SDK runtime.
//
// xdr.go is the dependency-free Stellar XDR subset the SDK needs: ScVal
// values, ContractEvent, and Soroban invoke transaction envelopes. It is
// hand-written (not generated) so the Go module has no third-party runtime
// dependency and CI does not need network access to fetch modules.
package streampay

import (
	"encoding/base32"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"math/big"
	"sort"
	"strings"
)

// XDRError is returned when XDR input is malformed or outside the supported subset.
type XDRError struct{ Message string }

func (e *XDRError) Error() string { return e.Message }

func xdrError(format string, args ...any) error {
	return &XDRError{Message: fmt.Sprintf(format, args...)}
}

// ScValEntry is one entry of an ScVal map.
type ScValEntry struct {
	Key ScVal
	Val ScVal
}

// ScVal is a decoded Soroban value. Kind is one of bool, void, error, u32,
// i32, u64, i64, u128, i128, u256, i256, bytes, string, symbol, vec, map,
// address. Integers are held in Int as *big.Int so i128/u128 values above
// int64 never pass through a float.
type ScVal struct {
	Kind    string
	Bool    bool
	Int     *big.Int
	Code    uint32
	Str     string
	Bytes   []byte
	Address string
	Vec     []ScVal
	Map     []ScValEntry
}

func boolScVal(v bool) ScVal              { return ScVal{Kind: "bool", Bool: v} }
func voidScVal() ScVal                    { return ScVal{Kind: "void"} }
func u32ScVal(v uint32) ScVal             { return ScVal{Kind: "u32", Int: new(big.Int).SetUint64(uint64(v))} }
func i32ScVal(v int32) ScVal              { return ScVal{Kind: "i32", Int: big.NewInt(int64(v))} }
func u64ScVal(v uint64) ScVal             { return ScVal{Kind: "u64", Int: new(big.Int).SetUint64(v)} }
func i64ScVal(v int64) ScVal              { return ScVal{Kind: "i64", Int: big.NewInt(v)} }
func i128ScVal(v *big.Int) ScVal          { return ScVal{Kind: "i128", Int: new(big.Int).Set(v)} }
func u128ScVal(v *big.Int) ScVal          { return ScVal{Kind: "u128", Int: new(big.Int).Set(v)} }
func stringScVal(v string) ScVal          { return ScVal{Kind: "string", Str: v} }
func symbolScVal(v string) ScVal          { return ScVal{Kind: "symbol", Str: v} }
func bytesScVal(v []byte) ScVal           { return ScVal{Kind: "bytes", Bytes: append([]byte(nil), v...)} }
func vecScVal(v []ScVal) ScVal            { return ScVal{Kind: "vec", Vec: v} }
func mapScVal(entries []ScValEntry) ScVal { return ScVal{Kind: "map", Map: entries} }

func addressScVal(address string) (ScVal, error) {
	if _, err := strkeyDecode(address); err != nil {
		return ScVal{}, err
	}
	return ScVal{Kind: "address", Address: address}, nil
}

// Int64 returns the integer value as int64 when it fits.
func (v ScVal) Int64() (int64, error) {
	if v.Int == nil {
		return 0, errors.New("scval has no integer value")
	}
	if !v.Int.IsInt64() {
		return 0, fmt.Errorf("integer %s does not fit int64", v.Int.String())
	}
	return v.Int.Int64(), nil
}

// Uint64 returns the integer value as uint64 when it fits.
func (v ScVal) Uint64() (uint64, error) {
	if v.Int == nil {
		return 0, errors.New("scval has no integer value")
	}
	if !v.Int.IsUint64() {
		return 0, fmt.Errorf("integer %s does not fit uint64", v.Int.String())
	}
	return v.Int.Uint64(), nil
}

// Canonical returns the canonical JSON-compatible form used by the shared
// conformance vectors: integers are decimal strings, addresses are strkeys,
// unit enums are their case name, maps become objects keyed by symbol.
func (v ScVal) Canonical() any {
	switch v.Kind {
	case "void":
		return nil
	case "bool":
		return v.Bool
	case "error":
		return v.Code
	case "u32", "i32", "u64", "i64", "u128", "i128", "u256", "i256":
		if v.Int == nil {
			return "0"
		}
		return v.Int.String()
	case "symbol", "string":
		return v.Str
	case "address":
		return v.Address
	case "bytes":
		return fmt.Sprintf("%x", v.Bytes)
	case "vec":
		if len(v.Vec) == 1 && v.Vec[0].Kind == "symbol" {
			return v.Vec[0].Str
		}
		out := make([]any, len(v.Vec))
		for i, item := range v.Vec {
			out[i] = item.Canonical()
		}
		return out
	case "map":
		out := make(map[string]any, len(v.Map))
		for _, entry := range v.Map {
			key := entry.Key.Str
			if entry.Key.Kind != "symbol" && entry.Key.Kind != "string" {
				key = fmt.Sprintf("%v", entry.Key.Canonical())
			}
			out[key] = entry.Val.Canonical()
		}
		return out
	default:
		return nil
	}
}

// ---------------------------------------------------------------------------
// strkey
// ---------------------------------------------------------------------------

const (
	versionAccount  = 6 << 3
	versionContract = 2 << 3
)

func crc16Xmodem(data []byte) uint16 {
	var crc uint16
	for _, b := range data {
		crc ^= uint16(b) << 8
		for i := 0; i < 8; i++ {
			if crc&0x8000 != 0 {
				crc = (crc << 1) ^ 0x1021
			} else {
				crc <<= 1
			}
		}
	}
	return crc
}

func strkeyEncode(version byte, payload []byte) string {
	body := append([]byte{version}, payload...)
	crc := crc16Xmodem(body)
	body = append(body, byte(crc&0xff), byte(crc>>8))
	return strings.TrimRight(base32.StdEncoding.EncodeToString(body), "=")
}

func strkeyDecode(value string) ([]byte, error) {
	raw, err := base32.StdEncoding.WithPadding(base32.NoPadding).DecodeString(strings.ToUpper(value))
	if err != nil {
		return nil, xdrError("invalid strkey %q: %v", value, err)
	}
	if len(raw) < 3 {
		return nil, xdrError("strkey %q is too short", value)
	}
	body, checksum := raw[:len(raw)-2], binary.LittleEndian.Uint16(raw[len(raw)-2:])
	if crc16Xmodem(body) != checksum {
		return nil, xdrError("strkey %q has a bad checksum", value)
	}
	if body[0] != versionAccount && body[0] != versionContract {
		return nil, xdrError("unsupported strkey version in %q", value)
	}
	if len(body) != 33 {
		return nil, xdrError("strkey %q must carry 32 bytes", value)
	}
	return append([]byte(nil), body[1:]...), nil
}

// ValidAddress reports whether value is a checksum-valid G... or C... strkey.
func ValidAddress(value string) bool {
	_, err := strkeyDecode(value)
	return err == nil
}

// ---------------------------------------------------------------------------
// XDR reading
// ---------------------------------------------------------------------------

type reader struct {
	data []byte
	off  int
}

func (r *reader) take(n int) ([]byte, error) {
	if n < 0 || r.off+n > len(r.data) {
		return nil, xdrError("incomplete XDR at offset %d, expected %d byte(s)", r.off, n)
	}
	chunk := r.data[r.off : r.off+n]
	r.off += n
	return chunk, nil
}

func (r *reader) int32() (int32, error) {
	b, err := r.take(4)
	if err != nil {
		return 0, err
	}
	return int32(binary.BigEndian.Uint32(b)), nil
}

func (r *reader) uint32() (uint32, error) {
	b, err := r.take(4)
	if err != nil {
		return 0, err
	}
	return binary.BigEndian.Uint32(b), nil
}

func (r *reader) int64() (int64, error) {
	b, err := r.take(8)
	if err != nil {
		return 0, err
	}
	return int64(binary.BigEndian.Uint64(b)), nil
}

func (r *reader) uint64() (uint64, error) {
	b, err := r.take(8)
	if err != nil {
		return 0, err
	}
	return binary.BigEndian.Uint64(b), nil
}

func (r *reader) varBytes() ([]byte, error) {
	n, err := r.uint32()
	if err != nil {
		return nil, err
	}
	if n > uint32(len(r.data)) {
		return nil, xdrError("invalid XDR length %d", n)
	}
	data, err := r.take(int(n))
	if err != nil {
		return nil, err
	}
	pad := (4 - int(n)%4) % 4
	if _, err := r.take(pad); err != nil {
		return nil, err
	}
	return data, nil
}

func (r *reader) varString() (string, error) {
	b, err := r.varBytes()
	if err != nil {
		return "", err
	}
	return string(b), nil
}

func (r *reader) optional() (bool, error) {
	flag, err := r.int32()
	if err != nil {
		return false, err
	}
	if flag != 0 && flag != 1 {
		return false, xdrError("invalid optional flag %d", flag)
	}
	return flag == 1, nil
}

// ReadScVal decodes one ScVal from raw XDR bytes.
func ReadScVal(raw []byte) (ScVal, error) {
	r := &reader{data: raw}
	v, err := readScVal(r)
	if err != nil {
		return ScVal{}, err
	}
	if r.off != len(raw) {
		return ScVal{}, xdrError("trailing bytes after ScVal")
	}
	return v, nil
}

// ReadScValB64 decodes a base64 ScVal (the shared vector resultXdr form).
func ReadScValB64(encoded string) (ScVal, error) {
	raw, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return ScVal{}, xdrError("invalid base64 ScVal: %v", err)
	}
	return ReadScVal(raw)
}

func readScVal(r *reader) (ScVal, error) {
	kind, err := r.int32()
	if err != nil {
		return ScVal{}, err
	}
	switch kind {
	case 0:
		b, err := r.int32()
		if err != nil {
			return ScVal{}, err
		}
		return boolScVal(b != 0), nil
	case 1:
		return voidScVal(), nil
	case 2:
		errorType, err := r.int32()
		if err != nil {
			return ScVal{}, err
		}
		if errorType != 0 {
			return ScVal{}, xdrError("unsupported SCError type %d", errorType)
		}
		code, err := r.uint32()
		if err != nil {
			return ScVal{}, err
		}
		return ScVal{Kind: "error", Code: code}, nil
	case 3:
		v, err := r.uint32()
		return ScVal{Kind: "u32", Int: new(big.Int).SetUint64(uint64(v))}, err
	case 4:
		v, err := r.int32()
		return ScVal{Kind: "i32", Int: big.NewInt(int64(v))}, err
	case 5:
		v, err := r.uint64()
		return ScVal{Kind: "u64", Int: new(big.Int).SetUint64(v)}, err
	case 6:
		v, err := r.int64()
		return ScVal{Kind: "i64", Int: big.NewInt(v)}, err
	case 7, 8:
		v, err := r.uint64()
		return ScVal{Kind: "u64", Int: new(big.Int).SetUint64(v)}, err
	case 9:
		b, err := r.take(16)
		if err != nil {
			return ScVal{}, err
		}
		return ScVal{Kind: "u128", Int: new(big.Int).SetBytes(b)}, nil
	case 10:
		b, err := r.take(16)
		if err != nil {
			return ScVal{}, err
		}
		return ScVal{Kind: "i128", Int: signedBigInt(b)}, nil
	case 11:
		b, err := r.take(32)
		if err != nil {
			return ScVal{}, err
		}
		return ScVal{Kind: "u256", Int: new(big.Int).SetBytes(b)}, nil
	case 12:
		b, err := r.take(32)
		if err != nil {
			return ScVal{}, err
		}
		return ScVal{Kind: "i256", Int: signedBigInt(b)}, nil
	case 13:
		b, err := r.varBytes()
		if err != nil {
			return ScVal{}, err
		}
		return bytesScVal(b), nil
	case 14:
		s, err := r.varString()
		if err != nil {
			return ScVal{}, err
		}
		return stringScVal(s), nil
	case 15:
		s, err := r.varString()
		if err != nil {
			return ScVal{}, err
		}
		return symbolScVal(s), nil
	case 16:
		present, err := r.optional()
		if err != nil {
			return ScVal{}, err
		}
		if !present {
			return ScVal{Kind: "vec"}, nil
		}
		n, err := r.uint32()
		if err != nil {
			return ScVal{}, err
		}
		items := make([]ScVal, 0, n)
		for i := uint32(0); i < n; i++ {
			item, err := readScVal(r)
			if err != nil {
				return ScVal{}, err
			}
			items = append(items, item)
		}
		return vecScVal(items), nil
	case 17:
		present, err := r.optional()
		if err != nil {
			return ScVal{}, err
		}
		if !present {
			return ScVal{Kind: "map"}, nil
		}
		n, err := r.uint32()
		if err != nil {
			return ScVal{}, err
		}
		entries := make([]ScValEntry, 0, n)
		for i := uint32(0); i < n; i++ {
			key, err := readScVal(r)
			if err != nil {
				return ScVal{}, err
			}
			val, err := readScVal(r)
			if err != nil {
				return ScVal{}, err
			}
			entries = append(entries, ScValEntry{Key: key, Val: val})
		}
		return mapScVal(entries), nil
	case 18:
		address, err := readSCAddress(r)
		if err != nil {
			return ScVal{}, err
		}
		return ScVal{Kind: "address", Address: address}, nil
	default:
		return ScVal{}, xdrError("unsupported ScVal kind %d", kind)
	}
}

func signedBigInt(b []byte) *big.Int {
	neg := len(b) > 0 && b[0]&0x80 != 0
	v := new(big.Int).SetBytes(b)
	if neg {
		mod := new(big.Int).Lsh(big.NewInt(1), uint(len(b)*8))
		v.Sub(v, mod)
	}
	return v
}

func readSCAddress(r *reader) (string, error) {
	addressType, err := r.int32()
	if err != nil {
		return "", err
	}
	switch addressType {
	case 0:
		publicKeyType, err := r.int32()
		if err != nil {
			return "", err
		}
		if publicKeyType != 0 {
			return "", xdrError("unsupported public key type %d", publicKeyType)
		}
		payload, err := r.take(32)
		if err != nil {
			return "", err
		}
		return strkeyEncode(versionAccount, payload), nil
	case 1:
		payload, err := r.take(32)
		if err != nil {
			return "", err
		}
		return strkeyEncode(versionContract, payload), nil
	default:
		return "", xdrError("unsupported SCAddress type %d", addressType)
	}
}

// ---------------------------------------------------------------------------
// Contract events
// ---------------------------------------------------------------------------

// ContractEvent is a decoded Soroban contract event.
type ContractEvent struct {
	Contract  string
	Topic     string
	Topics    []ScVal
	Data      map[string]ScVal
	EventType int32
}

// ReadContractEventB64 decodes a base64 ContractEvent.
func ReadContractEventB64(encoded string) (ContractEvent, error) {
	raw, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return ContractEvent{}, xdrError("invalid base64 event: %v", err)
	}
	r := &reader{data: raw}
	ext, err := r.int32()
	if err != nil {
		return ContractEvent{}, err
	}
	if ext != 0 {
		return ContractEvent{}, xdrError("unsupported ContractEvent ext %d", ext)
	}
	contract := "<none>"
	present, err := r.optional()
	if err != nil {
		return ContractEvent{}, err
	}
	if present {
		payload, err := r.take(32)
		if err != nil {
			return ContractEvent{}, err
		}
		contract = strkeyEncode(versionContract, payload)
	}
	eventType, err := r.int32()
	if err != nil {
		return ContractEvent{}, err
	}
	arm, err := r.int32()
	if err != nil {
		return ContractEvent{}, err
	}
	if arm != 0 {
		return ContractEvent{}, xdrError("unsupported ContractEvent body arm %d", arm)
	}
	count, err := r.uint32()
	if err != nil {
		return ContractEvent{}, err
	}
	topics := make([]ScVal, 0, count)
	for i := uint32(0); i < count; i++ {
		topic, err := readScVal(r)
		if err != nil {
			return ContractEvent{}, err
		}
		topics = append(topics, topic)
	}
	dataVal, err := readScVal(r)
	if err != nil {
		return ContractEvent{}, err
	}
	if r.off != len(raw) {
		return ContractEvent{}, xdrError("trailing bytes after ContractEvent")
	}
	if len(topics) == 0 || topics[0].Kind != "symbol" {
		return ContractEvent{}, xdrError("contract events must start with a symbol topic")
	}
	fields := map[string]ScVal{}
	if dataVal.Kind == "map" {
		for _, entry := range dataVal.Map {
			fields[entry.Key.Str] = entry.Val
		}
	} else if dataVal.Kind != "void" {
		return ContractEvent{}, xdrError("contract event data must be a struct map")
	}
	return ContractEvent{
		Contract:  contract,
		Topic:     topics[0].Str,
		Topics:    topics[1:],
		Data:      fields,
		EventType: eventType,
	}, nil
}

// ---------------------------------------------------------------------------
// Transaction envelopes
// ---------------------------------------------------------------------------

// Invocation is the invokeContract operation decoded from a transaction envelope.
type Invocation struct {
	Contract   string
	Function   string
	Args       []ScVal
	Source     string
	Fee        uint32
	Sequence   int64
	Signatures int
}

// ReadEnvelopeB64 decodes a v1 transaction envelope carrying one
// invokeHostFunction/invokeContract operation.
func ReadEnvelopeB64(encoded string) (Invocation, error) {
	raw, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return Invocation{}, xdrError("invalid base64 envelope: %v", err)
	}
	r := &reader{data: raw}
	envelopeType, err := r.int32()
	if err != nil {
		return Invocation{}, err
	}
	if envelopeType != 2 {
		return Invocation{}, xdrError("only v1 transaction envelopes are supported, got %d", envelopeType)
	}
	source, err := readMuxedAccount(r)
	if err != nil {
		return Invocation{}, err
	}
	fee, err := r.uint32()
	if err != nil {
		return Invocation{}, err
	}
	sequence, err := r.int64()
	if err != nil {
		return Invocation{}, err
	}
	if err := readPreconditions(r); err != nil {
		return Invocation{}, err
	}
	if err := readMemo(r); err != nil {
		return Invocation{}, err
	}
	opCount, err := r.uint32()
	if err != nil {
		return Invocation{}, err
	}
	if opCount == 0 {
		return Invocation{}, xdrError("transaction has no operations")
	}
	var contract, function string
	var args []ScVal
	for index := uint32(0); index < opCount; index++ {
		hasSource, err := r.optional()
		if err != nil {
			return Invocation{}, err
		}
		if hasSource {
			if _, err := readMuxedAccount(r); err != nil {
				return Invocation{}, err
			}
		}
		opType, err := r.int32()
		if err != nil {
			return Invocation{}, err
		}
		if opType != 24 {
			return Invocation{}, xdrError("expected invokeHostFunction, got operation %d", opType)
		}
		hostFunction, err := r.int32()
		if err != nil {
			return Invocation{}, err
		}
		if hostFunction != 0 {
			return Invocation{}, xdrError("expected invokeContract, got host function %d", hostFunction)
		}
		parsedContract, err := readSCAddress(r)
		if err != nil {
			return Invocation{}, err
		}
		parsedFunction, err := r.varString()
		if err != nil {
			return Invocation{}, err
		}
		argCount, err := r.uint32()
		if err != nil {
			return Invocation{}, err
		}
		parsedArgs := make([]ScVal, 0, argCount)
		for i := uint32(0); i < argCount; i++ {
			arg, err := readScVal(r)
			if err != nil {
				return Invocation{}, err
			}
			parsedArgs = append(parsedArgs, arg)
		}
		authCount, err := r.uint32()
		if err != nil {
			return Invocation{}, err
		}
		for i := uint32(0); i < authCount; i++ {
			if err := skipAuthEntry(r); err != nil {
				return Invocation{}, err
			}
		}
		if index == 0 {
			contract, function, args = parsedContract, parsedFunction, parsedArgs
		}
	}
	ext, err := r.int32()
	if err != nil {
		return Invocation{}, err
	}
	if ext != 0 {
		return Invocation{}, xdrError("assembled Soroban transaction data (ext v1) is not decoded by this SDK")
	}
	signatureCount, err := r.uint32()
	if err != nil {
		return Invocation{}, err
	}
	for i := uint32(0); i < signatureCount; i++ {
		if _, err := r.take(4); err != nil {
			return Invocation{}, err
		}
		if _, err := r.varBytes(); err != nil {
			return Invocation{}, err
		}
	}
	if r.off != len(raw) {
		return Invocation{}, xdrError("trailing bytes after TransactionEnvelope")
	}
	return Invocation{
		Contract: contract, Function: function, Args: args,
		Source: source, Fee: fee, Sequence: sequence, Signatures: int(signatureCount),
	}, nil
}

func readMuxedAccount(r *reader) (string, error) {
	kind, err := r.int32()
	if err != nil {
		return "", err
	}
	switch kind {
	case 0:
		payload, err := r.take(32)
		if err != nil {
			return "", err
		}
		return strkeyEncode(versionAccount, payload), nil
	case 1:
		payload, err := r.take(32)
		if err != nil {
			return "", err
		}
		if _, err := r.uint64(); err != nil {
			return "", err
		}
		return strkeyEncode(versionAccount, payload), nil
	default:
		return "", xdrError("unsupported muxed account kind %d", kind)
	}
}

func readPreconditions(r *reader) error {
	kind, err := r.int32()
	if err != nil {
		return err
	}
	switch kind {
	case 0:
		return nil
	case 1:
		if _, err := r.uint64(); err != nil {
			return err
		}
		_, err := r.uint64()
		return err
	default:
		return xdrError("unsupported preconditions kind %d", kind)
	}
}

func readMemo(r *reader) error {
	kind, err := r.int32()
	if err != nil {
		return err
	}
	switch kind {
	case 0:
		return nil
	case 1:
		_, err := r.varBytes()
		return err
	case 2:
		_, err := r.uint64()
		return err
	case 3, 4:
		_, err := r.take(32)
		return err
	default:
		return xdrError("unsupported memo kind %d", kind)
	}
}

func skipAsset(r *reader) error {
	kind, err := r.int32()
	if err != nil {
		return err
	}
	switch kind {
	case 0:
		return nil
	case 1:
		if _, err := r.take(4); err != nil {
			return err
		}
		_, err := r.take(32)
		return err
	case 2:
		if _, err := r.take(12); err != nil {
			return err
		}
		_, err := r.take(32)
		return err
	default:
		return xdrError("unsupported asset kind %d", kind)
	}
}

func skipAuthorizedInvocation(r *reader) error {
	kind, err := r.int32()
	if err != nil {
		return err
	}
	switch kind {
	case 0:
		if _, err := readSCAddress(r); err != nil {
			return err
		}
		if _, err := r.varString(); err != nil {
			return err
		}
		count, err := r.uint32()
		if err != nil {
			return err
		}
		for i := uint32(0); i < count; i++ {
			if _, err := readScVal(r); err != nil {
				return err
			}
		}
	case 1:
		preimageKind, err := r.int32()
		if err != nil {
			return err
		}
		if preimageKind == 0 {
			if _, err := readSCAddress(r); err != nil {
				return err
			}
			if _, err := r.take(32); err != nil {
				return err
			}
		} else if err := skipAsset(r); err != nil {
			return err
		}
		execKind, err := r.int32()
		if err != nil {
			return err
		}
		if execKind == 0 {
			if _, err := r.take(32); err != nil {
				return err
			}
		} else if err := skipAsset(r); err != nil {
			return err
		}
	default:
		return xdrError("unsupported authorized function kind %d", kind)
	}
	children, err := r.uint32()
	if err != nil {
		return err
	}
	for i := uint32(0); i < children; i++ {
		if err := skipAuthorizedInvocation(r); err != nil {
			return err
		}
	}
	return nil
}

func skipAuthEntry(r *reader) error {
	credentials, err := r.int32()
	if err != nil {
		return err
	}
	if credentials == 1 {
		if _, err := readSCAddress(r); err != nil {
			return err
		}
		if _, err := r.int64(); err != nil {
			return err
		}
		if _, err := r.uint32(); err != nil {
			return err
		}
		if _, err := readScVal(r); err != nil {
			return err
		}
	} else if credentials != 0 {
		return xdrError("unsupported SorobanCredentials kind %d", credentials)
	}
	return skipAuthorizedInvocation(r)
}

// ---------------------------------------------------------------------------
// XDR writing (argument encoding)
// ---------------------------------------------------------------------------

type writer struct{ buf []byte }

func (w *writer) i32(v int32)  { w.buf = binary.BigEndian.AppendUint32(w.buf, uint32(v)) }
func (w *writer) u32(v uint32) { w.buf = binary.BigEndian.AppendUint32(w.buf, v) }
func (w *writer) u64(v uint64) { w.buf = binary.BigEndian.AppendUint64(w.buf, v) }
func (w *writer) i64(v int64)  { w.buf = binary.BigEndian.AppendUint64(w.buf, uint64(v)) }
func (w *writer) raw(b []byte) { w.buf = append(w.buf, b...) }
func (w *writer) varBytes(b []byte) {
	w.u32(uint32(len(b)))
	w.buf = append(w.buf, b...)
	for len(b)%4 != 0 {
		w.buf = append(w.buf, 0)
		b = append(b, 0)
	}
}

func (w *writer) varString(s string) { w.varBytes([]byte(s)) }

func padded16(v *big.Int, signed bool) ([]byte, error) {
	if v == nil {
		v = big.NewInt(0)
	}
	if signed {
		min := new(big.Int).Neg(new(big.Int).Lsh(big.NewInt(1), 127))
		max := new(big.Int).Sub(new(big.Int).Lsh(big.NewInt(1), 127), big.NewInt(1))
		if v.Cmp(min) < 0 || v.Cmp(max) > 0 {
			return nil, xdrError("i128 out of range: %s", v.String())
		}
	} else if v.Sign() < 0 || v.BitLen() > 128 {
		return nil, xdrError("u128 out of range: %s", v.String())
	}
	mod := new(big.Int).Lsh(big.NewInt(1), 128)
	n := new(big.Int).Mod(v, mod)
	out := make([]byte, 16)
	b := n.Bytes()
	copy(out[16-len(b):], b)
	return out, nil
}

// EncodeScVal encodes an ScVal to XDR bytes.
func EncodeScVal(v ScVal) ([]byte, error) {
	var w writer
	switch v.Kind {
	case "bool":
		w.i32(0)
		if v.Bool {
			w.i32(1)
		} else {
			w.i32(0)
		}
	case "void":
		w.i32(1)
	case "error":
		w.i32(2)
		w.i32(0)
		w.u32(v.Code)
	case "u32":
		n, err := v.Uint64()
		if err != nil || n > 0xffffffff {
			return nil, xdrError("u32 out of range")
		}
		w.i32(3)
		w.u32(uint32(n))
	case "i32":
		n, err := v.Int64()
		if err != nil || n < -1<<31 || n >= 1<<31 {
			return nil, xdrError("i32 out of range")
		}
		w.i32(4)
		w.i32(int32(n))
	case "u64":
		n, err := v.Uint64()
		if err != nil {
			return nil, err
		}
		w.i32(5)
		w.u64(n)
	case "i64":
		n, err := v.Int64()
		if err != nil {
			return nil, err
		}
		w.i32(6)
		w.i64(n)
	case "u128":
		b, err := padded16(v.Int, false)
		if err != nil {
			return nil, err
		}
		w.i32(9)
		w.raw(b)
	case "i128":
		b, err := padded16(v.Int, true)
		if err != nil {
			return nil, err
		}
		w.i32(10)
		w.raw(b)
	case "bytes":
		w.i32(13)
		w.varBytes(v.Bytes)
	case "string":
		w.i32(14)
		w.varString(v.Str)
	case "symbol":
		w.i32(15)
		w.varString(v.Str)
	case "vec":
		w.i32(16)
		w.i32(1)
		w.u32(uint32(len(v.Vec)))
		for _, item := range v.Vec {
			raw, err := EncodeScVal(item)
			if err != nil {
				return nil, err
			}
			w.raw(raw)
		}
	case "map":
		w.i32(17)
		w.i32(1)
		entries := append([]ScValEntry(nil), v.Map...)
		sort.SliceStable(entries, func(i, j int) bool {
			return compareScVal(entries[i].Key, entries[j].Key) < 0
		})
		w.u32(uint32(len(entries)))
		for _, entry := range entries {
			rawKey, err := EncodeScVal(entry.Key)
			if err != nil {
				return nil, err
			}
			rawVal, err := EncodeScVal(entry.Val)
			if err != nil {
				return nil, err
			}
			w.raw(rawKey)
			w.raw(rawVal)
		}
	case "address":
		payload, err := strkeyDecode(v.Address)
		if err != nil {
			return nil, err
		}
		w.i32(18)
		if strings.HasPrefix(v.Address, "C") {
			w.i32(1)
			w.raw(payload)
		} else {
			w.i32(0)
			w.i32(0)
			w.raw(payload)
		}
	default:
		return nil, xdrError("cannot encode ScVal kind %q", v.Kind)
	}
	return w.buf, nil
}

var scValTypeOrder = map[string]int{
	"bool": 0, "void": 1, "error": 2, "u32": 3, "i32": 4, "u64": 5, "i64": 6,
	"u128": 9, "i128": 10, "u256": 11, "i256": 12, "bytes": 13, "string": 14,
	"symbol": 15, "vec": 16, "map": 17, "address": 18,
}

func compareScVal(a, b ScVal) int {
	ao, aok := scValTypeOrder[a.Kind]
	bo, bok := scValTypeOrder[b.Kind]
	if aok && bok && ao != bo {
		if ao < bo {
			return -1
		}
		return 1
	}
	switch a.Kind {
	case "bool":
		if a.Bool == b.Bool {
			return 0
		}
		if !a.Bool {
			return -1
		}
		return 1
	case "u32", "i32", "u64", "i64", "u128", "i128", "u256", "i256", "error":
		ai, bi := a.Int, b.Int
		if a.Kind == "error" {
			ai = new(big.Int).SetUint64(uint64(a.Code))
			bi = new(big.Int).SetUint64(uint64(b.Code))
		}
		if ai == nil {
			ai = big.NewInt(0)
		}
		if bi == nil {
			bi = big.NewInt(0)
		}
		return ai.Cmp(bi)
	case "bytes", "string", "symbol":
		as, bs := a.Str, b.Str
		if a.Kind == "bytes" {
			as, bs = string(a.Bytes), string(b.Bytes)
		}
		return strings.Compare(as, bs)
	case "address":
		return strings.Compare(a.Address, b.Address)
	case "vec":
		for i := 0; i < len(a.Vec) && i < len(b.Vec); i++ {
			if c := compareScVal(a.Vec[i], b.Vec[i]); c != 0 {
				return c
			}
		}
		if len(a.Vec) < len(b.Vec) {
			return -1
		}
		if len(a.Vec) > len(b.Vec) {
			return 1
		}
		return 0
	default:
		return 0
	}
}
