// Package ports defines the standard runtime port interfaces for Kerangka in Go.
package ports

import (
	"context"
	"errors"
)

// ErrNotFound is what Get, Update and Delete return for a record that does not exist, or that
// belongs to another tenant than the one of the call. Get may also return a nil record.
var ErrNotFound = errors.New("record not found")

// ErrNotUnique is what Create returns for a key that a record already has. For the value of another
// field that the model declares `unique`, return a NotUniqueError.
var ErrNotUnique = errors.New("record already exists")

// NotUniqueError is the ErrNotUnique of a `unique` field: another record, of the same tenant when the
// model has multitenancy, has its value. Create, Update and a transition answer it with the field that is at fault.
type NotUniqueError struct {
	// Field is the name the model gives the field.
	Field string
}

func (e *NotUniqueError) Error() string {
	return "another record already has this value of '" + e.Field + "'"
}

// Unwrap makes errors.Is(err, ErrNotUnique) true.
func (e *NotUniqueError) Unwrap() error { return ErrNotUnique }

// QueryOptions specifies pagination, sorting, and tenant scoping.
//
// A list under a read filter asks for one page after the other, from the Offset after the last
// record it has, until it has Total records. A store that answers with a part of the records must
// start at Offset, and keep one order from page to page.
type QueryOptions struct {
	TenantID string
	Limit    int
	Offset   int
	Sort     map[string]string
}

// QueryResult encapsulates query items and total matching record count.
type QueryResult[T any] struct {
	Items  []T
	Total  int
	Limit  int
	Offset int
}

// StorePort defines the persistence contract for entities.
//
// tenantID (QueryOptions.TenantID for Find) is the tenant the call acts in, and empty when the
// request named none. A store keeps the records of one tenant from another: with a tenant given,
// it finds, changes and deletes only what was created in it. For an entity that the model scopes by
// tenant, the record given to Create also holds the tenant under the property the model names, and
// Get and Find must return it: the server refuses a record that does not carry the caller's tenant,
// so a store that ignores tenantID fails instead of answering with another tenant's records.
//
// id is the text of a record's key: of the property the model declares as the key of the entity,
// such as sku, and of `id` when it declares none. Create returns ErrNotUnique when a record already
// has the key of the one it is given, and generates a key for one that has none, of the type that
// the model declares for it.
//
// A field that the model declares `unique` has no value twice, but any number of records may have
// none. In a model with multitenancy that is so within each tenant: two tenants may have the same
// value, and neither learns that of the other (ADR-0062). Create and Update return a NotUniqueError
// for one that would. The server does not look for it: only the store can check and write without
// another request in between.
//
// Records hold what JSON holds: text, numbers, booleans, null, []any and map[string]any. The engine
// also reads what a SQL driver hands back in place of text or a number: an integer of any size, a
// time.Time, and a type that marshals as text. A value that is not of the type its field declares is
// refused at the next update of its record (ADR-0054).
//
// Any error but those above is a failure of the store. The server logs it and answers 500 without
// its text.
type StorePort interface {
	Get(ctx context.Context, entityName string, id string, tenantID string) (map[string]any, error)
	Find(ctx context.Context, entityName string, filter map[string]any, opts QueryOptions) (*QueryResult[map[string]any], error)
	Create(ctx context.Context, entityName string, record map[string]any, tenantID string) (map[string]any, error)
	Update(ctx context.Context, entityName string, id string, patch map[string]any, tenantID string) (map[string]any, error)
	Delete(ctx context.Context, entityName string, id string, tenantID string) error
	Transaction(ctx context.Context, fn func(txStore StorePort) error) error
}

// BusPort defines the event publishing and subscription contract.
type BusPort interface {
	Publish(ctx context.Context, event string, payload any, metadata map[string]any) error
	Subscribe(ctx context.Context, event string, handler func(payload any, metadata map[string]any) error) (func(), error)
}

// CachePort defines the key-value caching contract.
type CachePort interface {
	Get(ctx context.Context, key string) (any, error)
	Set(ctx context.Context, key string, value any, ttlSeconds int) error
	Delete(ctx context.Context, key string) error
	InvalidatePattern(ctx context.Context, pattern string) error
}
