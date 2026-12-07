# Warm submodule layouts

Warm preparation accepts up to 128 submodule repositories across 16 recursive levels. Module names, checkout paths, and linked worktree metadata can contain spaces inside a path component, as well as dots, parentheses, plus signs, and at signs. The plugin binds each mount to its configured module, its gitlink commit, and the linked worktree's pointers. The controller and admission policies keep each repository's writable metadata within its own mount plan.

Paths containing annotation separators, traversal, or Git metadata components fall back to cold. A shared module can contain another module under its own `modules/` directory. Paths that overlap its other metadata are rejected. The 128-repository cap limits the size of the Kubernetes mount plan and the work of both admission policies.

Warm preparation still checks committed file contents exactly. A configured conversion that materializes different bytes causes a cold fallback. Repository-supplied programs remain disabled during warm preparation. The daemon runs configured workspace setup at its normal point after claim or cold creation.
