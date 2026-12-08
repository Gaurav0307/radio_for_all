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
			buf := make([]byte, chunkSize)
			if _, err := io.ReadFull(f, buf); err != nil {
				break
			}
			byteRate = binary.LittleEndian.Uint32(buf[8:12])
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
	return scanMp4BoxesForMvhd(f, 0, info.Size())
}

func scanMp4BoxesForMvhd(r io.ReadSeeker, start, end int64) int64 {
	pos := start
	var hdr [8]byte
	for pos+8 <= end {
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
			if dur := scanMp4BoxesForMvhd(r, pos+hdrSize, pos+boxSize); dur > 0 {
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
