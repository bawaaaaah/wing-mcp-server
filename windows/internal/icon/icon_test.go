package icon

import (
	"bytes"
	"encoding/binary"
	"testing"

	"github.com/tc-hib/winres"
)

func TestICOIsReadable(t *testing.T) {
	file := ICO(Faders, Green)
	if _, err := winres.LoadICO(bytes.NewReader(file)); err != nil {
		t.Fatal(err)
	}
	if count := binary.LittleEndian.Uint16(file[4:]); int(count) != len(Sizes) {
		t.Errorf("%d pictures", count)
	}
	last := file[6+16*(len(Sizes)-1):]
	if end := binary.LittleEndian.Uint32(last[8:]) + binary.LittleEndian.Uint32(last[12:]); int(end) != len(file) {
		t.Errorf("the last picture ends at %d of %d", end, len(file))
	}
}

func TestEveryGlyphShowsAtTheSmallestSize(t *testing.T) {
	for _, glyph := range []Glyph{Faders, Warning, Busy} {
		white := 0
		picture := Draw(glyph, Blue, 16)
		for i := 0; i < len(picture.Pix); i += 4 {
			if picture.Pix[i] > 200 && picture.Pix[i+3] == 255 {
				white++
			}
		}
		if white < 8 {
			t.Errorf("glyph %d has %d white pixels", glyph, white)
		}
		if picture.NRGBAAt(0, 0).A == 255 {
			t.Errorf("glyph %d has a square corner", glyph)
		}
	}
}
