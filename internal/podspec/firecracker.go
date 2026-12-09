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

const (
	firecrackerAuthName  = "firecracker-auth"
	firecrackerAuthMount = "/run/paseo-firecracker-auth"
)

func firecrackerAuth(ca string) Object {
	return Object{
		"name": firecrackerAuthName,
		"projected": Object{"sources": []Object{
			{"serviceAccountToken": Object{
				"path": "token", "audience": "paseo-firecracker", "expirationSeconds": 3600,
			}},
			{"configMap": Object{
				"name": ca, "items": []Object{{"key": "ca.crt", "path": "ca.crt"}},
			}},
		}},
	}
}

func configureFirecrackerClient(main Object, service, namespace string) {
	main["volumeMounts"] = append(objects(main["volumeMounts"]), Object{
		"name": firecrackerAuthName, "mountPath": firecrackerAuthMount, "readOnly": true,
	})
	main["env"] = append(objects(main["env"]),
		Object{"name": "E2E_FIRECRACKER_URL", "value": "https://" + service + "." + namespace + ".svc:8444"},
		Object{"name": "E2E_FIRECRACKER_TOKEN_FILE", "value": firecrackerAuthMount + "/token"},
		Object{"name": "E2E_FIRECRACKER_CA_FILE", "value": firecrackerAuthMount + "/ca.crt"},
	)
}
