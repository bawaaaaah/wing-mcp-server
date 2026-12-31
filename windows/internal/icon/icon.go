// Package icon draws the app's icons, so that no picture has to be kept in the repository.
package icon

import (
	"bytes"
	"encoding/binary"
	"image"
	"image/color"
	"math"
)

// Glyph is the drawing inside the square.
type Glyph int

const (
	// Faders are three faders of a console.
	Faders Glyph = iota
	// Warning is an exclamation mark.
	Warning
	// Busy is three dots.
	Busy
)

var (
	Green = color.NRGBA{0x1f, 0x9d, 0x55, 0xff}
	Amber = color.NRGBA{0xd9, 0x6c, 0x00, 0xff}
	Blue  = color.NRGBA{0x2b, 0x6c, 0xb0, 0xff}
	Grey  = color.NRGBA{0x6b, 0x72, 0x80, 0xff}
)

// Sizes are those Windows asks for in the tray and in the Explorer, at the usual screen scales.
var Sizes = []int{16, 20, 24, 32, 40, 48, 64}

// samples is how many points are looked at along each side of a pixel, for smooth edges.
const samples = 4

// Draw makes one size of an icon: a white glyph on a rounded square, readable on a light or dark taskbar.
func Draw(glyph Glyph, background color.NRGBA, size int) *image.NRGBA {
	picture := image.NewNRGBA(image.Rect(0, 0, size, size))
	for y := range size {
		for x := range size {
			inside, white := 0, 0
			for i := range samples * samples {
				// In sixteenths of the icon.
				u := (float64(x) + (float64(i%samples)+0.5)/samples) * 16 / float64(size)
				v := (float64(y) + (float64(i/samples)+0.5)/samples) * 16 / float64(size)
				if !roundedBox(u, v, 0, 0, 16, 16, 3.5) {
					continue
				}
				inside++
				if inGlyph(glyph, u, v) {
					white++
				}
			}
			if inside == 0 {
				continue
			}
			mix := func(c uint8) uint8 { return uint8((int(c)*(inside-white) + 255*white) / inside) }
			picture.SetNRGBA(x, y, color.NRGBA{
				mix(background.R), mix(background.G), mix(background.B), uint8(255 * inside / (samples * samples)),
			})
		}
	}
	return picture
}

func inGlyph(glyph Glyph, u, v float64) bool {
	switch glyph {
	case Warning:
		return roundedBox(u, v, 7, 3, 9, 10, 1) || roundedBox(u, v, 7, 11, 9, 13, 1)
	case Busy:
		return roundedBox(u, v, 3, 7, 5, 9, 1) || roundedBox(u, v, 7, 7, 9, 9, 1) || roundedBox(u, v, 11, 7, 13, 9, 1)
	default:
		for i, cap := range []float64{8, 4, 6} {
			left := 3 + 4*float64(i)
			if roundedBox(u, v, left+0.5, 3, left+1.5, 13, 0.5) || roundedBox(u, v, left-0.5, cap, left+2.5, cap+2, 0.5) {
				return true
			}
		}
		return false
	}
}

func roundedBox(u, v, left, top, right, bottom, radius float64) bool {
	dx := math.Max(0, math.Max(left+radius-u, u-(right-radius)))
	dy := math.Max(0, math.Max(top+radius-v, v-(bottom-radius)))
	return dx*dx+dy*dy <= radius*radius
}

// ICO is a .ico file with the icon in every size.
func ICO(glyph Glyph, background color.NRGBA) []byte {
	const directoryEntry, bitmapHeader = 16, 40
	var file, pictures bytes.Buffer
	// Writes to a bytes.Buffer do not fail, and every value has a fixed size.
	put := func(to *bytes.Buffer, values ...any) {
		for _, value := range values {
			_ = binary.Write(to, binary.LittleEndian, value)
		}
	}
	put(&file, uint16(0), uint16(1), uint16(len(Sizes)))
	for _, size := range Sizes {
		offset := 6 + directoryEntry*len(Sizes) + pictures.Len()
		// A row of the 1-bit mask is padded to 4 bytes. It is left empty: the alpha channel says it all.
		mask := (size + 31) / 32 * 4 * size
		length := bitmapHeader + 4*size*size + mask
		put(&file, uint8(size), uint8(size), uint16(0), uint16(1), uint16(32), uint32(length), uint32(offset))

		// The height counts the mask as well, and rows go from the bottom up.
		put(&pictures, uint32(bitmapHeader), int32(size), int32(2*size), uint16(1), uint16(32), [6]uint32{})
		picture := Draw(glyph, background, size)
		for y := size - 1; y >= 0; y-- {
			for x := range size {
				c := picture.NRGBAAt(x, y)
				pictures.Write([]byte{c.B, c.G, c.R, c.A})
			}
		}
		pictures.Write(make([]byte, mask))
	}
	return append(file.Bytes(), pictures.Bytes()...)
}
