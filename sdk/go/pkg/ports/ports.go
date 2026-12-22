// Package ports defines the standard runtime port interfaces for Kerangka in Go.
package ports

import (
	"context"
	"errors"
)

// ErrNotFound is what Get, Update and Delete return for a record that does not exist, or that
// belongs to another tenant than the one of the call. Get may also return a nil record.
var ErrNotFound = errors.New("record not found")

// ErrNotUnique is what Create returns for a key that a record already has, of any tenant.
var ErrNotUnique = errors.New("record already exists")

// QueryOptions specifies pagination, sorting, and tenant scoping.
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
// Any error but the two above is a failure of the store. The server logs it and answers 500 without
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
