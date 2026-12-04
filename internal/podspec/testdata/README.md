These expected manifests and mount inventories were captured from the Node.js
builder at tag `v0.8.20` using the inputs in `../build_test.go`. For the four
Pod manifests, only the MCP relay command and readiness probe were normalized to
the Go release's binary paths. The Go tests compare JSON values independently of
key order and require no Node.js tooling.
