package gateway

import (
	"encoding/json"
	"net/http"
	"slices"
)

func (g *Gateway) listPods(w http.ResponseWriter, r *http.Request, principal Principal) error {
	routes := make(map[string][]Route)
	for _, alias := range principal.aliases {
		route := principal.routes[alias]
		routes[route.Backend] = append(routes[route.Backend], route)
	}

	type inventory struct {
		backend string
		pods    []jsonObject
	}
	results := make(chan inventory, len(routes))
	for backend, allowed := range routes {
		go func() {
			status, body, err := g.backendJSON(r.Context(), allowed[0], http.MethodGet, "/v1/pods", nil)
			var pods []jsonObject
			if err == nil && status == http.StatusOK && json.Unmarshal(body["pods"], &pods) == nil {
				results <- inventory{backend, pods}
				return
			}
			results <- inventory{backend, nil}
		}()
	}

	rows := make([]jsonObject, 0)
	unavailable := make([]string, 0)
	for range routes {
		result := <-results
		if result.pods == nil {
			unavailable = append(unavailable, result.backend)
			continue
		}
		for _, pod := range result.pods {
			profile, _ := stringField(pod, "profile")
			privileged, valid := boolField(pod, "privileged")
			if !valid {
				continue
			}
			allowed := routes[result.backend]
			index := slices.IndexFunc(allowed, func(route Route) bool {
				return route.Profile == profile && route.Privileged == privileged
			})
			if index < 0 {
				continue
			}
			row := keep(pod, "name", "namespace", "warmPool", "state", "phase", "reason")
			row["profile"] = quoted(allowed[index].Alias)
			row["controller"] = quoted(result.backend)
			rows = append(rows, row)
		}
	}
	slices.Sort(unavailable)
	sendJSON(w, http.StatusOK, map[string]any{"pods": rows, "unavailable": unavailable})
	return nil
}
