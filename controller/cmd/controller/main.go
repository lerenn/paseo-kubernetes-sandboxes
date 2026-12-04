package main

import (
	"context"
	"log"
	"os"
	"os/signal"
	"syscall"

	"github.com/lerenn/paseo-kubernetes-sandboxes/controller/internal/backend"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := backend.Run(ctx, func(err error) { log.Print(err) }); err != nil {
		log.Fatal(err)
	}
}
