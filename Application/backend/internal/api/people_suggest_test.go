package api

import "testing"

func TestSuggestPairs(t *testing.T) {
	anchors := map[int][]vector{
		1: {vector{1, 0, 0}},
		2: {vector{0.8, 0.6, 0}},                    // 0.80 alike with 1
		3: {vector{0, 0, 1}, vector{0.75, 0, 0.66}}, // second average face: 0.75 with 1
		4: {vector{0, 1, 0}},                        // 0.60 with 2: below the limit
	}
	for _, vs := range anchors {
		for _, v := range vs {
			v.normalize()
		}
	}
	got := suggestPairs(anchors, nil, 0.70)
	if len(got) != 2 || got[0].A != 1 || got[0].B != 2 || got[1].A != 1 || got[1].B != 3 {
		t.Fatalf("got %+v", got)
	}
	if got[0].Similarity != 0.8 {
		t.Errorf("similarity %v", got[0].Similarity)
	}
	got = suggestPairs(anchors, map[[2]int]bool{{1, 2}: true}, 0.70)
	if len(got) != 1 || got[0].B != 3 {
		t.Errorf("dismissed pair still there: %+v", got)
	}
}

func TestTwoPeople(t *testing.T) {
	for _, c := range []struct {
		shared, smaller int
		want            bool
	}{{0, 5, false}, {2, 5, false}, {3, 183, false}, {101, 139, true}, {3, 20, true}} {
		if got := twoPeople(c.shared, c.smaller); got != c.want {
			t.Errorf("twoPeople(%d, %d) = %v", c.shared, c.smaller, got)
		}
	}
}
