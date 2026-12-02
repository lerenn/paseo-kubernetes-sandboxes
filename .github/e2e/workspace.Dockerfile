# The e2e sandbox image: Debian with Git, ssh and bash, and a paseo user (UID and GID 1000, home
# /home/paseo) as real sandbox images have. ssh finds ~/.ssh through the user's passwd entry.
FROM buildpack-deps:bookworm-scm
RUN groupadd -g 1000 paseo && useradd -u 1000 -g 1000 -m -d /home/paseo -s /bin/bash paseo
