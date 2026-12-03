// Command testfixture gives the admission fixtures access to the actual Pod builder.
package main

import (
	"encoding/json"
	"fmt"
	"os"

	"github.com/lerenn/paseo-kubernetes-sandboxes/internal/podspec"
)

func run() error {
	var input struct {
		Name        string
		Principal   string
		ProfileName string
		Profile     json.RawMessage
		Request     map[string]json.RawMessage
		Owner       podspec.Object
	}
	if err := json.NewDecoder(os.Stdin).Decode(&input); err != nil {
		return err
	}
	profile, err := podspec.DecodeProfile(input.ProfileName, input.Profile)
	if err != nil {
		return err
	}
	if input.Name == "" {
		return json.NewEncoder(os.Stdout).Encode(profile)
	}
	pod, err := podspec.Build(input.Name, input.Principal, input.ProfileName, profile, input.Request, input.Owner, nil, "")
	if err != nil {
		return err
	}
	return json.NewEncoder(os.Stdout).Encode(pod)
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
