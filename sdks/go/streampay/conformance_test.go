package streampay

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"testing"
)

type vectorExpectedTransaction struct {
	Contract   string         `json:"contract"`
	Function   string         `json:"function"`
	Args       map[string]any `json:"args"`
	Source     string         `json:"source"`
	Fee        string         `json:"fee"`
	Sequence   string         `json:"sequence"`
	Signatures int            `json:"signatures"`
}

type vectorExpectedError struct {
	Name string `json:"name"`
	Code uint32 `json:"code"`
}

type vectorExpected struct {
	Transaction vectorExpectedTransaction `json:"transaction"`
	Result      struct {
		Ok    any                  `json:"ok"`
		Error *vectorExpectedError `json:"error"`
	} `json:"result"`
	Events []map[string]any `json:"events"`
}

type vectorFile struct {
	Schema                 string         `json:"schema"`
	Name                   string         `json:"name"`
	SpecFingerprint        string         `json:"specFingerprint"`
	TransactionEnvelopeXdr string         `json:"transactionEnvelopeXdr"`
	ResultXdr              string         `json:"resultXdr"`
	EventsXdr              []string       `json:"eventsXdr"`
	Expected               vectorExpected `json:"expected"`
}

func normalizeJSON(t *testing.T, value any) any {
	t.Helper()
	raw, err := json.Marshal(value)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	var out any
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	return out
}

func assertJSONEqual(t *testing.T, label string, actual, expected any) {
	t.Helper()
	a, e := normalizeJSON(t, actual), normalizeJSON(t, expected)
	if !reflect.DeepEqual(a, e) {
		ab, _ := json.MarshalIndent(a, "", "  ")
		eb, _ := json.MarshalIndent(e, "", "  ")
		t.Fatalf("%s mismatch\nactual: %s\nexpected: %s", label, ab, eb)
	}
}

// TestConformanceVectors decodes every shared vector in sdks/vectors with the
// Go runtime and compares it with the recorded canonical expected payload.
func TestConformanceVectors(t *testing.T) {
	dir := filepath.Join("..", "..", "vectors")
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("read vectors: %v", err)
	}
	var names []string
	for _, entry := range entries {
		if !entry.IsDir() && filepath.Ext(entry.Name()) == ".json" {
			names = append(names, entry.Name())
		}
	}
	sort.Strings(names)
	if len(names) == 0 {
		t.Fatal("no conformance vectors found")
	}
	for _, name := range names {
		name := name
		t.Run(name, func(t *testing.T) {
			raw, err := os.ReadFile(filepath.Join(dir, name))
			if err != nil {
				t.Fatalf("read %s: %v", name, err)
			}
			var vector vectorFile
			if err := json.Unmarshal(raw, &vector); err != nil {
				t.Fatalf("parse %s: %v", name, err)
			}
			if vector.Schema != "streampay-vector/v1" {
				t.Fatalf("unexpected schema %q", vector.Schema)
			}
			if vector.SpecFingerprint != SpecFingerprint {
				t.Fatalf("vector spec fingerprint %s does not match generated %s", vector.SpecFingerprint, SpecFingerprint)
			}

			invocation, err := ReadEnvelopeB64(vector.TransactionEnvelopeXdr)
			if err != nil {
				t.Fatalf("decode envelope: %v", err)
			}
			argNames, ok := FunctionArguments[invocation.Function]
			if !ok {
				t.Fatalf("function %q is not in the generated spec", invocation.Function)
			}
			if len(argNames) != len(invocation.Args) {
				t.Fatalf("%s has %d args, spec declares %d", invocation.Function, len(invocation.Args), len(argNames))
			}
			args := map[string]any{}
			for i, arg := range invocation.Args {
				args[argNames[i]] = arg.Canonical()
			}
			actualTransaction := map[string]any{
				"contract":   invocation.Contract,
				"function":   invocation.Function,
				"args":       args,
				"source":     invocation.Source,
				"fee":        uint64String(uint64(invocation.Fee)),
				"sequence":   int64String(invocation.Sequence),
				"signatures": invocation.Signatures,
			}
			assertJSONEqual(t, "transaction", actualTransaction, map[string]any{
				"contract":   vector.Expected.Transaction.Contract,
				"function":   vector.Expected.Transaction.Function,
				"args":       vector.Expected.Transaction.Args,
				"source":     vector.Expected.Transaction.Source,
				"fee":        vector.Expected.Transaction.Fee,
				"sequence":   vector.Expected.Transaction.Sequence,
				"signatures": vector.Expected.Transaction.Signatures,
			})

			resultVal, err := ReadScValB64(vector.ResultXdr)
			if err != nil {
				t.Fatalf("decode result: %v", err)
			}
			if resultVal.Kind == "error" {
				if vector.Expected.Result.Error == nil {
					t.Fatalf("decoded contract error %d but vector expects ok", resultVal.Code)
				}
				if resultVal.Code != vector.Expected.Result.Error.Code {
					t.Fatalf("error code %d != expected %d", resultVal.Code, vector.Expected.Result.Error.Code)
				}
				name, ok := ErrorName(resultVal.Code)
				if !ok || name != vector.Expected.Result.Error.Name {
					t.Fatalf("error name %q (%v) != expected %q", name, ok, vector.Expected.Result.Error.Name)
				}
				contractErr := contractErrorFromCode(resultVal.Code)
				var typed *ContractError
				if !errors.As(contractErr, &typed) || typed.Name != vector.Expected.Result.Error.Name {
					t.Fatalf("contractErrorFromCode(%d) = %v", resultVal.Code, contractErr)
				}
			} else {
				if vector.Expected.Result.Error != nil {
					t.Fatalf("vector expects error %v but decoded %s", vector.Expected.Result.Error, resultVal.Kind)
				}
				actualOk := resultVal.Canonical()
				assertJSONEqual(t, "result", actualOk, vector.Expected.Result.Ok)
				// Exercise the generated typed decoder too.
				if _, err := DecodeAnyResult(invocation.Function, resultVal); err != nil {
					t.Fatalf("generated decoder for %s failed: %v", invocation.Function, err)
				}
			}

			if len(vector.EventsXdr) != len(vector.Expected.Events) {
				t.Fatalf("decoded %d events, vector expects %d", len(vector.EventsXdr), len(vector.Expected.Events))
			}
			for i, encoded := range vector.EventsXdr {
				event, err := ReadContractEventB64(encoded)
				if err != nil {
					t.Fatalf("decode event %d: %v", i, err)
				}
				topicFields, ok := EventTopicFields[event.Topic]
				if !ok {
					t.Fatalf("event topic %q is not in the generated spec", event.Topic)
				}
				if len(topicFields) != len(event.Topics) {
					t.Fatalf("event %s has %d topics, spec declares %d", event.Topic, len(event.Topics), len(topicFields))
				}
				topics := map[string]any{}
				for j, topic := range event.Topics {
					topics[topicFields[j]] = topic.Canonical()
				}
				data := map[string]any{}
				for key, value := range event.Data {
					data[key] = value.Canonical()
				}
				actualEvent := map[string]any{
					"contract": event.Contract,
					"name":     EventTopics[event.Topic],
					"topics":   topics,
					"data":     data,
				}
				assertJSONEqual(t, "event", actualEvent, vector.Expected.Events[i])
			}
		})
	}
}

func uint64String(v uint64) string {
	// Avoid strconv import churn in tests: format via json-free digits.
	if v == 0 {
		return "0"
	}
	var digits [20]byte
	i := len(digits)
	for v > 0 {
		i--
		digits[i] = byte('0' + v%10)
		v /= 10
	}
	return string(digits[i:])
}

func int64String(v int64) string {
	if v < 0 {
		// Sequences in vectors are non-negative; fall back to decimal via fmt-free path.
		return "-" + uint64String(uint64(-v))
	}
	return uint64String(uint64(v))
}
