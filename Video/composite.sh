#!/usr/bin/env bash
# Builds the comparison composites of the Pia shots from the recorder's takes (then
# python Video/cut_pia.py assembles the cut).
#
#   bash Video/composite.sh             # all of it
#   bash Video/composite.sh 04_eye      # only these shots
#   LABELS=0 bash Video/composite.sh    # without the "three.js standard" / "Custom shaders" captions
#
# In:  Video/Captures/<shot>_<take>.mp4 (recorder.recordShot, 1920x1080 @ 60)
# Out: Video/Captures/Composites/*.mp4
#
# The two takes of a shot have the same frames, so a wipe here is a moving mask over time-aligned
# takes: both keep playing through it. (ffmpeg's xfade would start the second take from its first
# frame at the transition.)

set -euo pipefail
cd "$( dirname "$0" )/Captures"
mkdir -p Composites

ONLY=" $* "
LABELS=${LABELS:-1}
# the cut's font (Video/cut_pia.py): Euclid Circular B if installed for this user, else Segoe UI
EUCLID="$(cygpath -m "$LOCALAPPDATA" 2>/dev/null)/Microsoft/Windows/Fonts/Euclid Circular B Regular.ttf"
[ -f "$EUCLID" ] || EUCLID='C:/Windows/Fonts/segoeui.ttf'
FONT=${FONT:-${EUCLID/:/\\:}}
ENC=( -c:v libx264 -preset slow -crf 15 -pix_fmt yuv420p -movflags +faststart -an )
OURS='Custom shaders'
STOCK='three.js standard'

# a caption in the bottom-left (x=l) or bottom-right (x=r) corner, between seconds $3 and $4
label() {

	[ "$LABELS" = 1 ] || { echo -n "null"; return; }
	local x='48'
	[ "$2" = r ] && x='w-tw-48'
	echo -n "drawtext=fontfile='$FONT':text='$1':x=$x:y=h-th-44:fontsize=30:fontcolor=white@0.9:shadowcolor=black@0.6:shadowx=2:shadowy=2:enable='between(t,$3,$4)'"

}

# wipe <shot> <from take> <to take> <start s> <length s> <from caption> <to caption>
# The "to" take is revealed from the left, behind a thin bright edge; smoothstep eased.
wipe() {

	local shot=$1 a=$2 b=$3 t0=$4 d=$5 la=$6 lb=$7
	[ "$ONLY" = '  ' ] || [[ "$ONLY" == *" $shot "* ]] || return 0
	local out="Composites/${shot}_wipe.mp4"
	local dur
	dur=$( ffprobe -v error -show_entries format=duration -of csv=p=0 "${shot}_${a}.mp4" )
	# the edge position in pixels at time t
	local edge="st(0,clip((t-$t0)/$d,0,1));W*ld(0)*ld(0)*(3-2*ld(0))"
	echo "$out"
	ffmpeg -v error -y -i "${shot}_${a}.mp4" -i "${shot}_${b}.mp4" -filter_complex "
		color=black:s=1920x1080:r=60:d=$dur,format=gray[k];
		color=white:s=1920x1080:r=60:d=$dur,format=gray[w];
		[k][w]overlay=x='$edge-W':eval=frame,format=gray[m];
		[1:v][m]alphamerge[top];
		[0:v][top]overlay=eval=frame[o];
		color=white@0.85:s=3x1080:r=60:d=$dur,format=yuva420p[ln];
		[o][ln]overlay=x='$edge-1':eval=frame:enable='between(t,$t0,$t0+$d)',
		$( label "$la" l 0 "$t0" ),$( label "$lb" l "$( awk "BEGIN { print $t0 + $d }" )" 999 ),format=yuv420p[v]" \
		-map '[v]' "${ENC[@]}" "$out"

}

# splitscreen <shot> <left take> <right take>: a static split at the middle with a thin divider
splitscreen() {

	local shot=$1 a=$2 b=$3
	[ "$ONLY" = '  ' ] || [[ "$ONLY" == *" $shot "* ]] || return 0
	local out="Composites/${shot}_split.mp4"
	echo "$out"
	ffmpeg -v error -y -i "${shot}_${a}.mp4" -i "${shot}_${b}.mp4" -filter_complex "
		[0:v]crop=iw/2:ih:0:0[l];[1:v]crop=iw/2:ih:iw/2:0[r];
		[l][r]hstack,drawbox=x=iw/2-1:y=0:w=3:h=ih:color=white@0.85:t=fill,
		$( label "$STOCK" l 0 999 ),$( label "$OURS" r 0 999 ),format=yuv420p[v]" \
		-map '[v]' "${ENC[@]}" "$out"

}

#    shot             from          to    start length  captions (from, to)
wipe 02_baseline      standard      lit   5.6   1.4       "$STOCK" "$OURS"
wipe 03_skin_split      standard      lit   1.2   4.5     "$STOCK" "$OURS"
wipe 03_skin_scatter  noscatter     lit   3     2       'Skin scattering off' 'Skin scattering on'
wipe 04_eye           standard      lit   2.6   2       "$STOCK" "$OURS"
wipe 05_hair_orbit    standard      lit   7.5   1.5       'Hair cards' 'Strand hair (.hair)'
