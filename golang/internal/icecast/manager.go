package icecast

import (
	"bufio"
	_ "embed"
	"fmt"
	"log"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

//go:embed radio.liq
var embeddedRadioLiq string

type Status struct {
	Managed    bool   `json:"managed"`
	State      string `json:"state"`
	Message    string `json:"message"`
	StreamURL  string `json:"streamUrl,omitempty"`
	IcecastPort int   `json:"icecastPort,omitempty"`
	HarborPort int    `json:"harborPort,omitempty"`
}

type Config struct {
	DataDir            string
	UploadsDir         string
	GetStationSettings func() map[string]any
}

type Manager struct {
	cfg Config
	mu  sync.Mutex

	appPort     int
	enabled     bool
	icecastCmd  *exec.Cmd
	iceDone     chan struct{}
	liqCmd      *exec.Cmd
	liqDone     chan struct{}
	icePort     int
	harborPort  int
	streamURL   string
	status      Status
	gen         uint64
}

func NewManager(cfg Config) *Manager {
	return &Manager{
		cfg: cfg,
		status: Status{
			Managed: false,
			State:   "stopped",
		},
	}
}

func (m *Manager) Enable(appPort int) {
	m.mu.Lock()
	m.appPort = appPort
	m.enabled = true
	m.mu.Unlock()
	go m.Reconcile()
}

func (m *Manager) GetStatus() Status {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.status
}

func (m *Manager) ResolveStreamURL(configured string) string {
	cleaned := strings.TrimSpace(configured)
	if cleaned != "" {
		return cleaned
	}
	if env := strings.TrimSpace(os.Getenv("ICECAST_STREAM_URL")); env != "" {
		return env
	}
	m.mu.Lock()
	url := m.streamURL
	m.mu.Unlock()
	if url != "" {
		return url
	}
	return "http://127.0.0.1:8000/radio.mp3"
}

func isPortAvailable(port int) bool {
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", port))
	if err != nil {
		return false
	}
	_ = ln.Close()
	return true
}

func pickPortExcluding(preferred, exclude, attempts int) int {
	for i := 0; i < attempts; i++ {
		cand := preferred + i
		if cand == exclude {
			continue
		}
		if isPortAvailable(cand) {
			return cand
		}
	}
	return 0
}

func pickPort(preferred int, attempts int) int {
	if p := pickPortExcluding(preferred, 0, attempts); p != 0 {
		return p
	}
	return preferred
}

func xmlEscape(s string) string {
	return strings.NewReplacer(
		"&", "&amp;",
		"<", "&lt;",
		">", "&gt;",
		`"`, "&quot;",
		"'", "&apos;",
	).Replace(s)
}

func stopProcess(cmd *exec.Cmd, done chan struct{}) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	_ = cmd.Process.Signal(syscall.SIGTERM)
	if done == nil {
		return
	}
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		_ = cmd.Process.Kill()
		<-done
	}
}

func (m *Manager) stopChildrenLocked() {
	liq := m.liqCmd
	liqDone := m.liqDone
	ice := m.icecastCmd
	iceDone := m.iceDone
	m.liqCmd = nil
	m.liqDone = nil
	m.icecastCmd = nil
	m.iceDone = nil
	m.streamURL = ""
	m.icePort = 0
	m.harborPort = 0
	m.gen++
	m.mu.Unlock()
	stopProcess(liq, liqDone)
	stopProcess(ice, iceDone)
	m.mu.Lock()
}

func (m *Manager) Stop() {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.enabled = false
	m.stopChildrenLocked()
	m.status = Status{Managed: false, State: "stopped"}
}

func loadRadioLiqScript() string {
	for _, cand := range []string{"broadcast/radio.liq", "../broadcast/radio.liq"} {
		if b, err := os.ReadFile(cand); err == nil && len(b) > 0 {
			return string(b)
		}
	}
	return embeddedRadioLiq
}

func (m *Manager) Reconcile() {
	m.mu.Lock()
	defer m.mu.Unlock()

	if !m.enabled || m.appPort <= 0 {
		return
	}

	st := m.cfg.GetStationSettings()
	mode, _ := st["broadcast_mode"].(string)
	customURL, _ := st["icecast_stream_url"].(string)
	customURL = strings.TrimSpace(customURL)
	envURL := strings.TrimSpace(os.Getenv("ICECAST_STREAM_URL"))

	if mode != "icecast" {
		if m.icecastCmd != nil || m.liqCmd != nil {
			log.Println("[icecast] Switching back to Direct mode — stopping managed Icecast & Liquidsoap")
			m.stopChildrenLocked()
		}
		m.status = Status{Managed: false, State: "stopped"}
		return
	}

	if os.Getenv("ICECAST_MANAGED") == "0" || customURL != "" || envURL != "" {
		if m.icecastCmd != nil || m.liqCmd != nil {
			m.stopChildrenLocked()
		}
		extURL := customURL
		if extURL == "" {
			extURL = envURL
		}
		m.status = Status{
			Managed:   false,
			State:     "external",
			Message:   "Using configured external Icecast stream.",
			StreamURL: extURL,
		}
		return
	}

	// Already running?
	if m.icecastCmd != nil && m.liqCmd != nil {
		return
	}

	// Check required system binaries
	var missing []string
	for _, bin := range []string{"icecast2", "liquidsoap", "ffmpeg"} {
		if _, err := exec.LookPath(bin); err != nil {
			missing = append(missing, bin)
		}
	}
	if len(missing) > 0 {
		m.status = Status{
			Managed: false,
			State:   "missing_binaries",
			Message: fmt.Sprintf("Missing system binaries: %s (install icecast2, liquidsoap, ffmpeg or run Docker Compose).", strings.Join(missing, ", ")),
		}
		log.Printf("[icecast] %s", m.status.Message)
		return
	}

	m.stopChildrenLocked()

	icePort := pickPortExcluding(8000, 0, 10)
	if icePort == 0 {
		icePort = pickPortExcluding(8002, 0, 10)
	}
	if icePort == 0 {
		m.status = Status{Managed: true, State: "error", Message: "No free TCP port available for Icecast2 (8000-8011)"}
		return
	}
	harborPort := pickPortExcluding(8005, icePort, 10)
	if harborPort == 0 {
		m.status = Status{Managed: true, State: "error", Message: "No free TCP port available for Harbor DJ input"}
		return
	}

	absData, err := filepath.Abs(m.cfg.DataDir)
	if err != nil {
		absData = m.cfg.DataDir
	}
	absUploads, err := filepath.Abs(m.cfg.UploadsDir)
	if err != nil {
		absUploads = m.cfg.UploadsDir
	}

	iceDir := filepath.Join(absData, "icecast")
	logDir := filepath.Join(iceDir, "logs")
	if err := os.MkdirAll(logDir, 0o755); err != nil {
		m.status = Status{Managed: true, State: "error", Message: err.Error()}
		return
	}

	xmlPath := filepath.Join(iceDir, "icecast.xml")
	liqPath := filepath.Join(iceDir, "radio.liq")

	iceSrcPass := os.Getenv("ICECAST_SOURCE_PASSWORD")
	if iceSrcPass == "" {
		iceSrcPass = "rfa-source-secret"
	}
	iceAdminPass := os.Getenv("ICECAST_ADMIN_PASSWORD")
	if iceAdminPass == "" {
		iceAdminPass = "rfa-icecast-admin"
	}
	harborPass := os.Getenv("HARBOR_DJ_PASSWORD")
	if harborPass == "" {
		harborPass = "rfa-dj-live"
	}

	xmlContent := fmt.Sprintf(`<icecast>
  <location>Radio For All Local Studio</location>
  <admin>admin@localhost</admin>
  <limits>
    <clients>250</clients>
    <sources>4</sources>
    <queue-size>524288</queue-size>
    <client-timeout>30</client-timeout>
    <header-timeout>15</header-timeout>
    <source-timeout>10</source-timeout>
    <burst-on-connect>1</burst-on-connect>
    <burst-size>32768</burst-size>
  </limits>
  <authentication>
    <source-password>%s</source-password>
    <relay-password>rfa-relay-secret</relay-password>
    <admin-user>admin</admin-user>
    <admin-password>%s</admin-password>
  </authentication>
  <hostname>127.0.0.1</hostname>
  <listen-socket>
    <port>%d</port>
    <bind-address>0.0.0.0</bind-address>
  </listen-socket>
  <http-headers>
    <header name="Access-Control-Allow-Origin" value="*" />
    <header name="Access-Control-Allow-Headers" value="Origin, Accept, Content-Type, Icy-MetaData" />
  </http-headers>
  <mount type="normal">
    <mount-name>/radio.mp3</mount-name>
    <charset>UTF-8</charset>
    <public>0</public>
  </mount>
  <mount type="normal">
    <mount-name>/radio.opus</mount-name>
    <charset>UTF-8</charset>
    <public>0</public>
  </mount>
  <fileserve>1</fileserve>
  <paths>
    <basedir>/usr/share/icecast2</basedir>
    <logdir>%s</logdir>
    <webroot>/usr/share/icecast2/web</webroot>
    <adminroot>/usr/share/icecast2/admin</adminroot>
    <alias source="/" destination="/status.xsl"/>
  </paths>
  <logging>
    <accesslog>access.log</accesslog>
    <errorlog>error.log</errorlog>
    <loglevel>3</loglevel>
    <logsize>10000</logsize>
  </logging>
</icecast>
`, xmlEscape(iceSrcPass), xmlEscape(iceAdminPass), icePort, xmlEscape(logDir))

	if err := os.WriteFile(xmlPath, []byte(xmlContent), 0o644); err != nil {
		m.status = Status{Managed: true, State: "error", Message: err.Error()}
		return
	}
	if err := os.WriteFile(liqPath, []byte(loadRadioLiqScript()), 0o644); err != nil {
		m.status = Status{Managed: true, State: "error", Message: err.Error()}
		return
	}

	iceOutFile, _ := os.OpenFile(filepath.Join(logDir, "icecast-proc.log"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	iceCmd := exec.Command("icecast2", "-c", xmlPath)
	if iceOutFile != nil {
		iceCmd.Stdout = iceOutFile
		iceCmd.Stderr = iceOutFile
	}
	if err := iceCmd.Start(); err != nil {
		if iceOutFile != nil {
			_ = iceOutFile.Close()
		}
		m.status = Status{Managed: true, State: "error", Message: "Failed to start icecast2: " + err.Error()}
		return
	}
	m.icecastCmd = iceCmd
	iceDone := make(chan struct{})
	m.iceDone = iceDone
	m.icePort = icePort
	m.harborPort = harborPort
	m.streamURL = fmt.Sprintf("http://127.0.0.1:%d/radio.mp3", icePort)
	m.status = Status{
		Managed:     true,
		State:       "starting",
		Message:     fmt.Sprintf("Starting local Icecast2 (port %d) + Liquidsoap...", icePort),
		StreamURL:   m.streamURL,
		IcecastPort: icePort,
		HarborPort:  harborPort,
	}
	curGen := m.gen
	go m.watchExit(curGen, iceCmd, iceDone, iceOutFile, "icecast2")

	// Wait briefly for Icecast socket to accept connections before starting Liquidsoap
	m.mu.Unlock()
	for i := 0; i < 20; i++ {
		if conn, dialErr := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", icePort), 200*time.Millisecond); dialErr == nil {
			_ = conn.Close()
			break
		}
		time.Sleep(200 * time.Millisecond)
	}
	m.mu.Lock()
	if m.gen != curGen || !m.enabled {
		if m.icecastCmd == iceCmd {
			m.stopChildrenLocked()
		}
		return
	}

	liqLogFile, _ := os.OpenFile(filepath.Join(logDir, "liquidsoap.log"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	liqCmd := exec.Command("liquidsoap", liqPath)
	baseURL := fmt.Sprintf("http://127.0.0.1:%d", m.appPort)
	liqCmd.Env = append(os.Environ(),
		"RFA_API_URL="+baseURL+"/api/internal/liquidsoap/next?format=annotate",
		"RFA_NOW_PLAYING_URL="+baseURL+"/api/internal/liquidsoap/now-playing",
		"RFA_POLL_URL="+baseURL+"/api/internal/liquidsoap/poll",
		"ICECAST_HOST=127.0.0.1",
		"ICECAST_PORT="+strconv.Itoa(icePort),
		"ICECAST_SOURCE_PASSWORD="+iceSrcPass,
		"HARBOR_DJ_PORT="+strconv.Itoa(harborPort),
		"HARBOR_DJ_PASSWORD="+harborPass,
		"LIQUIDSOAP_UPLOADS_DIR="+absUploads,
	)
	if liqLogFile != nil {
		liqCmd.Stdout = liqLogFile
		liqCmd.Stderr = liqLogFile
	}
	if err := liqCmd.Start(); err != nil {
		if liqLogFile != nil {
			_ = liqLogFile.Close()
		}
		m.stopChildrenLocked()
		m.status = Status{Managed: true, State: "error", Message: "Failed to start liquidsoap: " + err.Error()}
		return
	}
	m.liqCmd = liqCmd
	liqDone := make(chan struct{})
	m.liqDone = liqDone
	m.status = Status{
		Managed:     true,
		State:       "running",
		Message:     fmt.Sprintf("Icecast2 (:%d) & Liquidsoap active (Harbor DJ :%d)", icePort, harborPort),
		StreamURL:   m.streamURL,
		IcecastPort: icePort,
		HarborPort:  harborPort,
	}
	log.Printf("[icecast] Managed broadcast started: Icecast=http://127.0.0.1:%d Harbor=:%d", icePort, harborPort)

	go m.watchExit(curGen, liqCmd, liqDone, liqLogFile, "liquidsoap")
}

func (m *Manager) watchExit(gen uint64, cmd *exec.Cmd, done chan struct{}, logF *os.File, name string) {
	err := cmd.Wait()
	close(done)
	if logF != nil {
		_ = logF.Close()
	}
	m.mu.Lock()
	if m.gen != gen || !m.enabled {
		m.mu.Unlock()
		return
	}
	errMsg := name + " exited unexpectedly"
	if err != nil {
		errMsg = fmt.Sprintf("%s exited: %v", name, err)
	}
	log.Printf("[icecast] %s", errMsg)
	m.stopChildrenLocked()
	m.status = Status{Managed: true, State: "error", Message: errMsg}
	m.mu.Unlock()
}

// Suppress unused import lint if needed
var _ = bufio.ErrTooLong
