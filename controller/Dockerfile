FROM golang:1.24-bookworm AS build
WORKDIR /src
COPY go.mod go.sum ./
COPY controller/ ./controller/
COPY gateway/ ./gateway/
COPY internal/ ./internal/
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/ \
  ./controller/cmd/controller ./gateway/cmd/gateway ./controller/cmd/mcp-relay \
  ./controller/cmd/session-bootstrap ./controller/cmd/retire-fenced

FROM scratch
COPY --from=build /out/controller /paseo-controller
COPY --from=build /out/gateway /paseo-gateway
COPY --from=build /out/mcp-relay /paseo-mcp-relay
COPY --from=build /out/session-bootstrap /paseo-session-bootstrap
COPY --from=build /out/retire-fenced /paseo-retire-fenced
COPY charts/paseo-sandboxes/files/docker-sidecar.json /charts/paseo-sandboxes/files/docker-sidecar.json
COPY charts/paseo-sandboxes/files/mcp-relay.json /charts/paseo-sandboxes/files/mcp-relay.json
USER 1000:1000
ENTRYPOINT ["/paseo-controller"]
