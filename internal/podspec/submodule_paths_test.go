package podspec

import (
	"encoding/json"
	"testing"
)

func TestParseSubmoduleMountPaths(t *testing.T) {
	parent := Submodule{Module: ".audio library (+)", Admin: "worktree preview"}
	child := Submodule{Module: parent.Module + "/modules/nested (+)", Admin: "gitdir"}
	cases := []struct {
		name    string
		modules []Submodule
		valid   bool
	}{
		{"nested and spaced names", []Submodule{child, parent}, true},
		{"private refs overlap", []Submodule{parent, {Module: parent.Module + "/refs/child", Admin: "child"}}, false},
		{"private objects overlap", []Submodule{parent, {Module: parent.Module + "/modules", Admin: "child"}}, false},
		{"worktrees overlap", []Submodule{{Module: "child/worktrees/sibling", Admin: "child"}}, false},
		{"duplicate", []Submodule{parent, parent}, false},
		{"traversal", []Submodule{{Module: "parent/../child", Admin: "child"}}, false},
		{"Git metadata", []Submodule{{Module: "parent/.GiT/child", Admin: "child"}}, false},
		{"annotation delimiter", []Submodule{{Module: "parent/child,other", Admin: "child"}}, false},
		{"admin nesting", []Submodule{{Module: "child", Admin: "admin/child"}}, false},
	}
	for i := range cases {
		tc := cases[i]
		t.Run(tc.name, func(t *testing.T) {
			raw, err := json.Marshal(GitLayout{Layout: "linked", Admin: "root", Submodules: tc.modules})
			if err != nil {
				t.Fatal(err)
			}
			layout, err := ParseGitLayout(raw, json.RawMessage(`"/repo/.git"`))
			if !tc.valid {
				if err == nil {
					t.Fatal("invalid layout accepted")
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if want := ".audio library (+):worktree preview,.audio library (+)/modules/nested (+):gitdir"; layout.SubmoduleAnnotation() != want {
				t.Fatalf("annotation = %q, want %q", layout.SubmoduleAnnotation(), want)
			}
		})
	}
}
