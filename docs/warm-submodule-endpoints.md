# Daemon-approved warm submodule endpoints

An endpoint entry contains an exact destination URL, or an exact source and its destination separated by one space. Set the key for the registered project's origin as it appears in the daemon's source checkout. For example, run this as the daemon user.

```sh
git config --global --add 'paseo.https://git.example.test/team/app.warmSubmoduleEndpoint' \
  'https://mirror.example.test/team/library'
git config --global --add 'paseo.https://git.example.test/team/app.warmSubmoduleEndpoint' \
  'https://git.example.test/team/tools ssh://git@git.example.test/team/tools'
```

The same approval applies to the project's recursive modules. Each alternate repository needs its own entry. Git uses the daemon's credential helper, HTTPS path-scope and SSH configuration for the approved destination. Choose destinations the daemon should authenticate to. Repository-local approval entries and URL rewrites have no authority over warm preparation. Edit or remove an approval to invalidate affected warm reservations.
