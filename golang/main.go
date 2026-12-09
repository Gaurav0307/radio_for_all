package main

import (
	"context"
	"embed"
	"flag"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"radio_for_all/internal/server"
)

//go:embed all:dist
var embeddedDist embed.FS

func envOrDefault(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func resolveDefaultDir(envKey, localName string) string {
	if v := os.Getenv(envKey); v != "" {
		return v
	}
	if _, err := os.Stat(localName); err == nil {
		return localName
	}
	parent := filepath.Join("..", localName)
	if _, err := os.Stat(parent); err == nil {
		return parent
	}
	return localName
}

func main() {
	port := flag.String("port", envOrDefault("PORT", "8080"), "HTTP port to listen on")
	dataDir := flag.String("data", resolveDefaultDir("DATA_DIR", "data"), "Directory for SQLite database and session secret")
	uploadsDir := flag.String("uploads", resolveDefaultDir("UPLOADS_DIR", "uploads"), "Directory for audio and branding uploads")
	flag.Parse()

	distSub, err := fs.Sub(embeddedDist, "dist")
	if err != nil {
		log.Fatalf("failed to open embedded frontend: %v", err)
	}

	app, err := server.NewApp(server.AppConfig{
		DataDir:     *dataDir,
		UploadsDir:  filepath.Join(*uploadsDir, "audio"),
		BrandingDir: filepath.Join(*uploadsDir, "branding"),
		DistFS:      distSub,
	})
	if err != nil {
		log.Fatalf("failed to initialize application: %v", err)
	}

	app.Broadcaster.Start()

	ln, err := net.Listen("tcp", ":"+*port)
	if err != nil {
		log.Fatalf("listen error: %v", err)
	}
	actualPort := *port
	if tcpAddr, ok := ln.Addr().(*net.TCPAddr); ok {
		if app.Icecast != nil {
			app.Icecast.Enable(tcpAddr.Port)
		}
	}

	httpSrv := &http.Server{
		Addr:              ":" + actualPort,
		Handler:           app.Handler,
		ReadHeaderTimeout: 15 * time.Second,
	}

	go func() {
		log.Printf("Radio For All (single-binary Go server) listening on http://localhost:%s (data=%s, uploads=%s)", actualPort, *dataDir, *uploadsDir)
		if err := httpSrv.Serve(ln); err != nil && err != http.ErrServerClosed {
			log.Fatalf("server error: %v", err)
		}
	}()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	<-sigCh

	log.Println("Shutting down Radio For All...")
	if app.Icecast != nil {
		app.Icecast.Stop()
	}
	app.Broadcaster.Stop()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = httpSrv.Shutdown(ctx)
	_ = app.DB.Close()
}
