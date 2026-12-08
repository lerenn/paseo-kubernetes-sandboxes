package podspec

const (
	firecrackerName  = "firecracker"
	firecrackerMount = "/run/paseo-firecracker"
)

func firecrackerResources() Object {
	return Object{
		"requests": Object{"cpu": "500m", "memory": "2Gi", "ephemeral-storage": "2Gi"},
		"limits": Object{
			"cpu": "4", "memory": "4Gi", "ephemeral-storage": "12Gi",
			"lab.lerenn.net/firecracker": "1",
		},
	}
}

func firecrackerSidecar(image string, mount Object) Object {
	container := restricted(Object{
		"name": firecrackerName, "image": image,
		"command":      []string{"/usr/local/bin/paseo-firecracker"},
		"volumeMounts": []Object{mount},
		"resources":    firecrackerResources(),
	})
	security := object(container["securityContext"])
	security["runAsNonRoot"] = false
	security["runAsUser"] = 0
	security["runAsGroup"] = 1000
	security["capabilities"] = Object{"drop": []string{"ALL"}, "add": []string{"NET_ADMIN"}}
	return container
}
