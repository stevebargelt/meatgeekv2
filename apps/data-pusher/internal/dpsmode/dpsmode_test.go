package dpsmode

import (
	"testing"
	"time"
)

// #925: the live workflows copy this line into their run summaries, in whole
// seconds, rounded to the nearest.
func TestEnrolmentLine(t *testing.T) {
	for _, tc := range []struct {
		took time.Duration
		want string
	}{
		{0, "enrolment: dev-1 assigned after 0 s"},
		{129*time.Second + 400*time.Millisecond, "enrolment: dev-1 assigned after 129 s"},
		{129*time.Second + 600*time.Millisecond, "enrolment: dev-1 assigned after 130 s"},
	} {
		if got := EnrolmentLine("dev-1", tc.took); got != tc.want {
			t.Errorf("EnrolmentLine(%s) = %q, want %q", tc.took, got, tc.want)
		}
	}
}
