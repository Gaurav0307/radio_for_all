package audio

import (
	"encoding/binary"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/dhowden/tag"
	"github.com/tcolgate/mp3"
)

type Metadata struct {
	Title      string
	Artist     string
	Album      string
	DurationMs int64
}

var (
	sepRe   = regexp.MustCompile(`[_-]+`)
	spaceRe = regexp.MustCompile(`\s+`)
)

func CleanTitleFromFilename(originalName string) string {
	base := strings.TrimSuffix(filepath.Base(originalName), filepath.Ext(originalName))
	s := sepRe.ReplaceAllString(base, " ")
	s = spaceRe.ReplaceAllString(s, " ")
	return strings.TrimSpace(s)
}

func ExtractMetadata(filePath, originalName string, clientDurationSec float64) Metadata {
	title := CleanTitleFromFilename(originalName)
	if title == "" {
		title = "Untitled Track"
	}
	meta := Metadata{
		Title:  title,
		Artist: "Unknown Artist",
	}

	if f, err := os.Open(filePath); err == nil {
		if m, err := tag.ReadFrom(f); err == nil {
			if t := strings.TrimSpace(m.Title()); t != "" {
				meta.Title = t
			}
			if a := strings.TrimSpace(m.Artist()); a != "" {
				meta.Artist = a
			}
			if al := strings.TrimSpace(m.Album()); al != "" {
				meta.Album = al
			}
		}
		f.Close()
	}

	ext := strings.ToLower(filepath.Ext(originalName))
	switch ext {
	case ".wav":
		meta.DurationMs = parseWavDurationMs(filePath)
	case ".mp3":
		meta.DurationMs = parseMp3DurationMs(filePath)
	case ".flac":
		meta.DurationMs = parseFlacDurationMs(filePath)
	case ".m4a", ".mp4", ".aac":
		meta.DurationMs = parseM4aDurationMs(filePath)
	case ".ogg", ".oga", ".opus":
		meta.DurationMs = parseOggDurationMs(filePath)
	}

	if meta.DurationMs <= 0 && clientDurationSec > 0 {
		meta.DurationMs = int64(clientDurationSec*1000 + 0.5)
	}
	if meta.DurationMs <= 0 {
		meta.DurationMs = 180000
	}
	return meta
}

func parseWavDurationMs(filePath string) int64 {
	f, err := os.Open(filePath)
	if err != nil {
		return 0
	}
	defer f.Close()

	var header [12]byte
	if _, err := io.ReadFull(f, header[:]); err != nil {
		return 0
	}
	if string(header[0:4]) != "RIFF" || string(header[8:12]) != "WAVE" {
		return 0
	}

	var byteRate uint32
	var dataSize uint32

	for {
		var chunkHdr [8]byte
		if _, err := io.ReadFull(f, chunkHdr[:]); err != nil {
			break
		}
		chunkID := string(chunkHdr[0:4])
		chunkSize := binary.LittleEndian.Uint32(chunkHdr[4:8])

		if chunkID == "fmt " && chunkSize >= 16 {
			var fmtHdr [16]byte
			if _, err := io.ReadFull(f, fmtHdr[:]); err != nil {
				break
			}
			byteRate = binary.LittleEndian.Uint32(fmtHdr[8:12])
			if rem := int64(chunkSize) - 16; rem > 0 {
				if _, err := f.Seek(rem, io.SeekCurrent); err != nil {
					break
				}
			}
		} else if chunkID == "data" {
			dataSize = chunkSize
			break
		} else {
			if _, err := f.Seek(int64(chunkSize), io.SeekCurrent); err != nil {
				break
			}
		}
		if chunkSize%2 == 1 {
			_, _ = f.Seek(1, io.SeekCurrent)
		}
	}

	if byteRate == 0 || dataSize == 0 {
		return 0
	}
	return (int64(dataSize) * 1000) / int64(byteRate)
}

func parseMp3DurationMs(filePath string) int64 {
	f, err := os.Open(filePath)
	if err != nil {
		return 0
	}
	defer f.Close()

	d := mp3.NewDecoder(f)
	var frame mp3.Frame
	var skipped int
	var totalSeconds float64
	for {
		if err := d.Decode(&frame, &skipped); err != nil {
			break
		}
		totalSeconds += frame.Duration().Seconds()
	}
	if totalSeconds <= 0 {
		return 0
	}
	return int64(totalSeconds*1000 + 0.5)
}

func parseFlacDurationMs(filePath string) int64 {
	f, err := os.Open(filePath)
	if err != nil {
		return 0
	}
	defer f.Close()

	var magic [4]byte
	if _, err := io.ReadFull(f, magic[:]); err != nil || string(magic[:]) != "fLaC" {
		return 0
	}

	var blockHdr [4]byte
	if _, err := io.ReadFull(f, blockHdr[:]); err != nil {
		return 0
	}
	blockType := blockHdr[0] & 0x7f
	if blockType != 0 {
		return 0
	}
	var streamInfo [34]byte
	if _, err := io.ReadFull(f, streamInfo[:]); err != nil {
		return 0
	}
	// Bytes 10..17 contain: 20-bit sampleRate | 3-bit channels | 5-bit bps | 36-bit totalSamples
	val := binary.BigEndian.Uint64(streamInfo[10:18])
	sampleRate := (val >> 44) & 0xFFFFF
	totalSamples := val & 0xFFFFFFFFF
	if sampleRate == 0 || totalSamples == 0 {
		return 0
	}
	return int64((totalSamples * 1000) / sampleRate)
}

func parseM4aDurationMs(filePath string) int64 {
	f, err := os.Open(filePath)
	if err != nil {
		return 0
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil {
		return 0
	}
	return scanMp4BoxesForMvhd(f, 0, info.Size(), 0)
}

const maxMp4BoxDepth = 16
const maxMp4BoxesPerLevel = 4096

func scanMp4BoxesForMvhd(r io.ReadSeeker, start, end int64, depth int) int64 {
	if depth > maxMp4BoxDepth {
		return 0
	}
	pos := start
	var hdr [8]byte
	for count := 0; pos+8 <= end && count < maxMp4BoxesPerLevel; count++ {
		if _, err := r.Seek(pos, io.SeekStart); err != nil {
			return 0
		}
		if _, err := io.ReadFull(r, hdr[:]); err != nil {
			return 0
		}
		size32 := binary.BigEndian.Uint32(hdr[0:4])
		boxType := string(hdr[4:8])
		boxSize := int64(size32)
		hdrSize := int64(8)

		if boxSize == 1 {
			var extSize [8]byte
			if _, err := io.ReadFull(r, extSize[:]); err != nil {
				return 0
			}
			boxSize = int64(binary.BigEndian.Uint64(extSize[:]))
			hdrSize = 16
		} else if boxSize == 0 {
			boxSize = end - pos
		}

		if boxSize < hdrSize || pos+boxSize > end {
			return 0
		}

		if boxType == "moov" {
			if dur := scanMp4BoxesForMvhd(r, pos+hdrSize, pos+boxSize, depth+1); dur > 0 {
				return dur
			}
		} else if boxType == "mvhd" {
			var version [1]byte
			if _, err := io.ReadFull(r, version[:]); err != nil {
				return 0
			}
			if version[0] == 0 {
				var body [19]byte
				if _, err := io.ReadFull(r, body[:]); err != nil {
					return 0
				}
				timescale := binary.BigEndian.Uint32(body[11:15])
				duration := binary.BigEndian.Uint32(body[15:19])
				if timescale > 0 && duration > 0 {
					return (int64(duration) * 1000) / int64(timescale)
				}
			} else if version[0] == 1 {
				var body [31]byte
				if _, err := io.ReadFull(r, body[:]); err != nil {
					return 0
				}
				timescale := binary.BigEndian.Uint32(body[19:23])
				duration := binary.BigEndian.Uint64(body[23:31])
				if timescale > 0 && duration > 0 {
					return int64((duration * 1000) / uint64(timescale))
				}
			}
			return 0
		}
		pos += boxSize
	}
	return 0
}

func parseOggDurationMs(filePath string) int64 {
	f, err := os.Open(filePath)
	if err != nil {
		return 0
	}
	defer f.Close()

	st, err := f.Stat()
	if err != nil || st.Size() < 36 {
		return 0
	}

	headLen := st.Size()
	if headLen > 4096 {
		headLen = 4096
	}
	headBuf := make([]byte, headLen)
	if _, err := io.ReadFull(f, headBuf); err != nil {
		return 0
	}

	var sampleRate uint64
	var preSkip uint64
	if idx := strings.Index(string(headBuf), "OpusHead"); idx >= 0 && idx+16 <= len(headBuf) {
		sampleRate = 48000
		preSkip = uint64(binary.LittleEndian.Uint16(headBuf[idx+10 : idx+12]))
	} else if idx := strings.Index(string(headBuf), "\x01vorbis"); idx >= 0 && idx+16 <= len(headBuf) {
		sampleRate = uint64(binary.LittleEndian.Uint32(headBuf[idx+12 : idx+16]))
	}
	if sampleRate == 0 {
		return 0
	}

	tailSize := int64(65536)
	if st.Size() < tailSize {
		tailSize = st.Size()
	}
	if _, err := f.Seek(st.Size()-tailSize, io.SeekStart); err != nil {
		return 0
	}
	tailBuf := make([]byte, tailSize)
	if _, err := io.ReadFull(f, tailBuf); err != nil {
		return 0
	}

	for i := len(tailBuf) - 27; i >= 0; i-- {
		if tailBuf[i] == 'O' && tailBuf[i+1] == 'g' && tailBuf[i+2] == 'g' && tailBuf[i+3] == 'S' && tailBuf[i+4] == 0 {
			granule := binary.LittleEndian.Uint64(tailBuf[i+6 : i+14])
			if granule == ^uint64(0) || granule <= preSkip {
				continue
			}
			samples := granule - preSkip
			return int64((samples * 1000) / sampleRate)
		}
	}
	return 0
}
