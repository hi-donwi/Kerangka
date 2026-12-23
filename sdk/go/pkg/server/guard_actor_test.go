package server_test

import (
	"net/http"
	"testing"

	"github.com/hi-donwi/kerangka/sdk/go/pkg/server"
)

func TestTheAuthorOfADocumentCannotApproveIt(t *testing.T) {
	srv := server.New(document(t, `{"kir": "0.1", "app": "papers", "entities": {"Paper": {"key": "id", "fields": {
		"id": {"type": "string"},
		"status": {"type": "enum", "values": ["open", "approved"], "default": "open"},
		"author": {"type": "string"}
	}, "workflow": {"field": "status", "states": ["open", "approved"], "initial": "open", "transitions": {
		"approve": {"from": "open", "to": "approved",
			"when": {"$expr": "!=", "args": [{"$bind": "actor.id"}, {"$bind": "author"}]}}
	}}}}}`), nil)
	author, colleague := caller{id: "u-1"}, caller{id: "u-2"}
	author.record(t, srv, http.StatusCreated, "POST", "/api/Paper", `{"id": "p-1", "author": "u-1"}`)

	const approve = "/api/Paper/p-1/transitions/approve"
	author.refused(t, srv, http.StatusUnprocessableEntity, "GUARD_FAILED", "POST", approve, "")
	colleague.record(t, srv, http.StatusOK, "POST", approve, "")
}
