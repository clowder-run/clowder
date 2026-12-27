package main

import (
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"
)

// Schedule is a cron expression of five fields, read in a time zone.
type Schedule struct {
	Cron     string `json:"cron"`
	TimeZone string `json:"timeZone"`
}

// maxDays is how far to look for a matching day: February 29 can be eight years away.
const maxDays = 8*366 + 1

type cron struct {
	// Each has a bit set for every value that matches.
	minute, hour, day, month, weekday uint64
	// Cron runs on either the day or the weekday when both are given.
	eitherDay bool
	location  *time.Location
}

func (s Schedule) parse() (cron, error) {
	location, err := time.LoadLocation(s.TimeZone)
	if err != nil {
		return cron{}, fmt.Errorf("unknown time zone %q", s.TimeZone)
	}
	fields := strings.Fields(s.Cron)
	if len(fields) != 5 {
		return cron{}, fmt.Errorf("invalid schedule %q: it needs five fields", s.Cron)
	}

	c := cron{
		location:  location,
		eitherDay: !strings.HasPrefix(fields[2], "*") && !strings.HasPrefix(fields[4], "*"),
	}
	for i, field := range []struct {
		bits     *uint64
		min, max int
	}{{&c.minute, 0, 59}, {&c.hour, 0, 23}, {&c.day, 1, 31}, {&c.month, 1, 12}, {&c.weekday, 0, 7}} {
		if *field.bits, err = cronField(fields[i], field.min, field.max); err != nil {
			return cron{}, fmt.Errorf("invalid schedule %q: %w", s.Cron, err)
		}
	}
	// Sunday is both 0 and 7.
	c.weekday |= c.weekday >> 7 & 1
	return c, nil
}

// cronField reads lists of "*", "5" and "1-5", each with an optional "/2".
func cronField(field string, lowest, highest int) (uint64, error) {
	var bits uint64
	for part := range strings.SplitSeq(field, ",") {
		span, stepText, stepped := strings.Cut(part, "/")
		step := 1
		if stepped {
			var err error
			if step, err = strconv.Atoi(stepText); err != nil || step < 1 {
				return 0, fmt.Errorf("%q isn't a step", part)
			}
		}

		from, to := lowest, highest
		if span != "*" {
			start, end, ranged := strings.Cut(span, "-")
			var err error
			if from, err = strconv.Atoi(start); err != nil {
				return 0, fmt.Errorf("%q isn't a number", part)
			}
			if ranged {
				if to, err = strconv.Atoi(end); err != nil {
					return 0, fmt.Errorf("%q isn't a range", part)
				}
			} else if !stepped {
				to = from
			}
		}
		if from < lowest || to > highest || from > to {
			return 0, fmt.Errorf("%q isn't between %d and %d", part, lowest, highest)
		}
		for value := from; value <= to; value += step {
			bits |= 1 << value
		}
	}
	return bits, nil
}

func (c cron) runsOn(date time.Time) bool {
	if c.month>>int(date.Month())&1 == 0 {
		return false
	}
	day, weekday := c.day>>date.Day()&1 == 1, c.weekday>>int(date.Weekday())&1 == 1
	if c.eitherDay {
		return day || weekday
	}
	return day && weekday
}

// times lists when it runs on the day that is offset days from now.
func (c cron) times(now time.Time, offset int) []time.Time {
	local := now.In(c.location)
	// Noon exists on every day, unlike midnight.
	date := time.Date(local.Year(), local.Month(), local.Day()+offset, 12, 0, 0, 0, c.location)
	if !c.runsOn(date) {
		return nil
	}
	var times []time.Time
	for hour := range 24 {
		for minute := range 60 {
			if c.hour>>hour&1 == 1 && c.minute>>minute&1 == 1 {
				times = append(times,
					time.Date(date.Year(), date.Month(), date.Day(), hour, minute, 0, 0, c.location))
			}
		}
	}
	// A time the clock skips moves past later ones when it changes by less than an hour.
	slices.SortFunc(times, time.Time.Compare)
	return times
}

// lastOccurrence is the latest time at or before now the schedule asked for a backup.
func (s Schedule) lastOccurrence(now time.Time) (time.Time, error) {
	c, err := s.parse()
	if err != nil {
		return time.Time{}, err
	}
	for back := range maxDays {
		times := c.times(now, -back)
		for i := len(times) - 1; i >= 0; i-- {
			if !times[i].After(now) {
				return times[i], nil
			}
		}
	}
	return time.Time{}, fmt.Errorf("the schedule %q never runs", s.Cron)
}

// next is the first time after now the schedule asks for a backup.
func (s Schedule) next(now time.Time) (time.Time, error) {
	c, err := s.parse()
	if err != nil {
		return time.Time{}, err
	}
	for ahead := range maxDays {
		for _, occurrence := range c.times(now, ahead) {
			if occurrence.After(now) {
				return occurrence, nil
			}
		}
	}
	return time.Time{}, fmt.Errorf("the schedule %q never runs", s.Cron)
}
