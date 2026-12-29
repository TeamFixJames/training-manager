import { NextResponse } from 'next/server';
import { auth0 } from '../../../lib/auth0';
import { db } from '../../../lib/db';

const PASSING_SCORE = 80;

const headers = {
  Authorization: `Bearer ${process.env.LW_TOKEN}`,
  'Lw-Client': process.env.LW_CLIENT_ID,
  Accept: 'application/json'
};

async function getAuthenticatedManager() {
  const session = await auth0.getSession();

  if (!session?.user?.email) {
    return null;
  }

  return session.user.email.toLowerCase();
}


async function fetchUserCourses(userId) {
  const response = await fetch(
    `${process.env.LW_API_URL}/users/${encodeURIComponent(
      userId
    )}/courses`,
    {
      headers,
      cache: 'no-store'
    }
  );

  const payload = await response.json();

  if (!response.ok) {
    const error = new Error(
      payload?.error ||
        `User course enrollment request failed (${response.status})`
    );

    error.status = response.status;
    error.details = payload;

    throw error;
  }

  return payload;
}

async function fetchAllProgress(userId) {
  const courses = [];
  let page = 1;
  let totalPages = 1;

  do {
    const response = await fetch(
      `${process.env.LW_API_URL}/users/${encodeURIComponent(
        userId
      )}/progress?page=${page}`,
      {
        headers,
        cache: 'no-store'
      }
    );

    const payload = await response.json();

    if (!response.ok) {
      const error = new Error(
        payload?.error ||
          `Training activity request failed (${response.status})`
      );

      error.status = response.status;
      error.details = payload;

      throw error;
    }

    courses.push(
      ...(Array.isArray(payload?.data)
        ? payload.data
        : [])
    );

    totalPages = Number(
      payload?.meta?.totalPages || 1
    );

    page += 1;
  } while (page <= totalPages);

  return courses;
}

const RECENT_EVENT_TYPES = new Map([
  ['login', 'Logged in'],
  ['visit_course', 'Visited course'],
  ['complete_course', 'Completed course'],
  ['session_scheduled', 'Session scheduled'],
  ['session_attended', 'Session attended'],
  ['certificate_awarded', 'Certificate awarded'],
  ['certificate_issued', 'Certificate issued']
]);

async function fetchRecentEventLogs(userId) {
  const collected = [];
  let totalPages = 1;
  for (let page = 1; page <= Math.min(totalPages, 4); page++) {
    const url = `${process.env.LW_API_URL}/event-logs?user_id=${encodeURIComponent(userId)}&page=${page}`;
    const response = await fetch(url, { headers, cache: 'no-store' });
    if (!response.ok) throw new Error(`Event logs request failed (${response.status})`);
    const payload = await response.json();
    const rows = Array.isArray(payload?.data) ? payload.data : [];
    for (const row of rows) {
      if (String(row?.user?.id || '') !== String(userId)) continue;
      const activity = String(row?.activity || '');
      if (!RECENT_EVENT_TYPES.has(activity)) continue;
      const created = Number(row?.created);
      if (!Number.isFinite(created) || created <= 0) continue;
      const info = row?.additional_info || {};
      const product = info.course || info.product || info.products || info.session || {};
      const detail = typeof product === 'string' ? product :
        (product?.name || product?.title || product?.id || '');
      collected.push({
        id: `${activity}:${created}:${row?.id || ''}:${detail}`,
        date: new Date(created * 1000).toISOString(),
        title: RECENT_EVENT_TYPES.get(activity),
        detail: String(detail).slice(0, 180),
        activity
      });
    }
    totalPages = Math.max(1, Math.min(4, Number(payload?.meta?.totalPages || payload?.meta?.total_pages || 1)));
    if (!rows.length) break;
  }
  return collected;
}

function flattenActivities(courses) {
  const activities = [];

  for (const course of courses) {
    for (
      const section of
      course?.progress_per_section_unit || []
    ) {
      for (const unit of section?.units || []) {
        activities.push({
          courseId: course.course_id || '',
          sectionId: section.section_id || '',
          sectionName: section.section_name || '',
          unitId: unit.unit_id || '',
          title: unit.unit_name || '',
          type: unit.unit_type || '',

          completed:
            unit.unit_status === 'completed',

          progress: Number(
            unit.unit_progress_rate || 0
          ),

          score:
            typeof unit.score_on_unit === 'number'
              ? unit.score_on_unit
              : typeof unit.score === 'number'
                ? unit.score
                : null,

          durationSeconds:
            typeof unit.unit_duration === 'number'
              ? unit.unit_duration
              : null,

          timeSpentSeconds:
            typeof unit.time_on_unit === 'number'
              ? unit.time_on_unit
              : 0
        });
      }
    }
  }

  return activities;
}

function normalizeTitle(value = '') {
  return String(value)
    .toLowerCase()
    .replace(/[’‘`]/g, "'")
    .replace(/&/g, ' and ')
    .replace(/\bq\.?\s*c\.?\b/g, 'qc')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\bthe\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const titleAliases = new Map([
  [
    normalizeTitle('Now What?!'),
    normalizeTitle('Now What!?')
  ],
  [
    normalizeTitle('Selling a Complicated Job'),
    normalizeTitle('Selling Complicated Jobs')
  ],
  [
    normalizeTitle('Q.C. Lite'),
    normalizeTitle('QC Lite')
  ],
  [
    normalizeTitle('Speaking in Layman’s Terms'),
    normalizeTitle("Speaking in Layman's Terms")
  ],
  [
    normalizeTitle('Don’t Be Afraid'),
    normalizeTitle("Don't Be Afraid")
  ],
  [
    normalizeTitle(
      'Fear of Dealing with an Upset Customer'
    ),
    normalizeTitle(
      'Fear of Dealing With an Upset Customer'
    )
  ],
  [
    normalizeTitle(
      'Technician Quote & Close Ratio'
    ),
    normalizeTitle(
      'Technician Quote and Close Ratio'
    )
  ],
  [
    normalizeTitle(
      'Difference Between Gross Profit & Markup'
    ),
    normalizeTitle(
      'Difference Between Gross Profit and Markup'
    )
  ],
  [
    normalizeTitle(
      'Why Scripting is Important'
    ),
    normalizeTitle(
      'Why Scripting Is Important'
    )
  ],
  [
    normalizeTitle(
      'Delivering Good News vs Bad News'
    ),
    normalizeTitle(
      'Delivering Good News vs. Bad News'
    )
  ],
  [
    normalizeTitle(
      'Overcoming No’s and Objections'
    ),
    normalizeTitle(
      "Overcoming No's and Objections"
    )
  ],
  [
    normalizeTitle(
      'Under Promising and Always Over Delivering'
    ),
    normalizeTitle(
      'Under Promising and Over Delivering'
    )
  ],
  [
    normalizeTitle(
      'Selling From Your Wallet vs. Our Customers’'
    ),
    normalizeTitle(
      "Selling From Your Wallet vs. Our Customers'"
    )
  ],
  [
    normalizeTitle('Why Can’t I Close?'),
    normalizeTitle("Why Can't I Close?")
  ],
  [
    normalizeTitle('Pivoting the Script'),
    normalizeTitle('Pivoting The Script')
  ],
  [
    normalizeTitle('Rules For Discounting'),
    normalizeTitle('Rules for Discounting')
  ]
]);

function normalizedCertificationTitle(title) {
  const normalized = normalizeTitle(title);

  return (
    titleAliases.get(normalized) ||
    normalized
  );
}

function certificationCourse(path, event) {
  if (path?.type !== 'cert') {
    return '';
  }

  const section = String(
    event?.section || ''
  );

  const match = section.match(
    /SECTION\s+(\d+)/i
  );

  const sectionNumber = Number(
    match?.[1] || 0
  );

  if (
    sectionNumber >= 1 &&
    sectionNumber <= 5
  ) {
    return 'foundations';
  }

  if (
    sectionNumber >= 6 &&
    sectionNumber <= 10
  ) {
    return 'advanced';
  }

  return '';
}

function findCertificationActivity(
  path,
  event,
  activities
) {
  const courseId =
    certificationCourse(path, event);

  if (!courseId) {
    return null;
  }

  const wantedTitle =
    normalizedCertificationTitle(
      event?.title || ''
    );

  const matches = activities.filter(
    (activity) =>
      activity.type === 'video' &&
      activity.courseId === courseId &&
      normalizedCertificationTitle(
        activity.title
      ) === wantedTitle
  );

  return matches.length === 1
    ? matches[0]
    : null;
}

/*
 * Required section exams.
 *
 * The LMS only marks these exams complete
 * after they have been passed.
 */
const SECTION_EXAMS = [
  {
    section: 1,
    courseId: 'foundations',
    title:
      'TEST - Next Level Leadership and Culture'
  },
  {
    section: 2,
    courseId: 'foundations',
    title: 'TEST - Selling 101'
  },
  {
    section: 3,
    courseId: 'foundations',
    title:
      'TEST - Making a Great Impression'
  },
  {
    section: 4,
    courseId: 'foundations',
    title:
      'TEST - Know Confidence and No Fear'
  },
  {
    section: 5,
    courseId: 'foundations',
    title:
      'TEST - Untapped Resources'
  },
  {
    section: 6,
    courseId: 'advanced',
    title:
      'TEST - Tracking Your Numbers'
  },
  {
    section: 7,
    courseId: 'advanced',
    title: 'TEST - Scripting'
  },
  {
    section: 8,
    courseId: 'advanced',
    title:
      'TEST - Wowing Your Customer'
  },
  {
    section: 9,
    courseId: 'advanced',
    title:
      'TEST - High Level Sales: Part 1'
  },
  {
    section: 10,
    courseId: 'advanced',
    title:
      'TEST - High Level Sales: Part 2'
  }
];

const CERTIFICATION_EXAMS = {
  level1: {
    courseId:
      'salesfixcert2026levelone',

    unitId:
      '68dbead9dcda1518060590fc',

    title:
      '2026 Level One Certification Exam'
  },

  level2: {
    courseId:
      'salesfixcert2026l2',

    unitId:
      '68a4daed4cf3192de30aa0ea',

    title:
      '2026 Level 2 Sales Fix Certification'
  }
};

function findSectionExam(
  exam,
  activities
) {
  const wantedTitle =
    normalizeTitle(exam.title);

  const matches = activities.filter(
    (activity) =>
      activity.courseId === exam.courseId &&
      activity.type === 'assessmentV2' &&
      normalizeTitle(activity.title) ===
        wantedTitle
  );

  return matches.length === 1
    ? matches[0]
    : null;
}

function buildSectionExamState(
  activities
) {
  return SECTION_EXAMS.map((exam) => {
    const activity =
      findSectionExam(
        exam,
        activities
      );

    const score =
      typeof activity?.score === 'number'
        ? activity.score
        : null;

    const completed =
      activity?.completed === true;

    /*
     * Completion status is authoritative.
     *
     * The LMS does not mark the required
     * section exam complete until it has
     * been passed.
     */
    const passed = completed;

    return {
      section: exam.section,
      courseId: exam.courseId,
      unitId: activity?.unitId || '',
      title: exam.title,

      completed,
      passed,

      score,
      requiredScore: PASSING_SCORE,

      passSource:
        'completion_status'
    };
  });
}

function buildCertificationExamState(
  definition,
  activities
) {
  const activity =
    activities.find(
      (item) =>
        item.courseId ===
          definition.courseId &&
        item.unitId ===
          definition.unitId
    );

  const completed =
    activity?.completed === true;

  const score =
    typeof activity?.score === 'number'
      ? activity.score
      : null;

  const progress =
    typeof activity?.progress === 'number'
      ? activity.progress
      : 0;

  const timeSpentSeconds =
    Number(
      activity?.timeSpentSeconds || 0
    );

  return {
    courseId:
      definition.courseId,

    unitId:
      definition.unitId,

    title:
      definition.title,

    found:
      Boolean(activity),

    completed,

    /*
     * Certification exam pass status
     * follows LMS completion status.
     */
    passed:
      completed,

    score,

    progress,

    attempted:
      Boolean(
        activity &&
        (
          progress > 0 ||
          timeSpentSeconds > 0 ||
          completed
        )
      ),

    timeSpentSeconds,

    passSource:
      'completion_status'
  };
}

/*
 * v60: Certification status is a progress snapshot, not an activity event.
 * A unit's first observed status establishes its baseline. Only a later
 * observed incomplete -> complete transition creates a dated feed item.
 * Missing units are not observations and must not clear a saved baseline.
 */
function updateExamActivityV60(previous, sectionExams, level1Exam, level2Exam, detectedAt) {
  const records = new Map();
  for (const item of Array.isArray(previous) ? previous : []) {
    if (item && typeof item.key === 'string' && typeof item.passed === 'boolean') {
      records.set(item.key, item);
    }
  }

  function observe(exam, label, name, found) {
    if (!found || !exam?.courseId || !exam?.unitId) return;

    // Include the real course and unit IDs, so a replacement exam cannot
    // inherit the completion history of an older certification.
    const key = JSON.stringify([exam.courseId, exam.unitId]);
    const prior = records.get(key);
    const passed = exam.passed === true;
    const next = { key, passed, entry: prior?.entry || null };

    // The first observed status is a baseline, never a dated activity.
    if (prior?.passed === false && passed && !next.entry) {
      const score = typeof exam.score === 'number' && Number.isFinite(exam.score)
        ? exam.score : null;
      // A low reported score and completed status may coexist (e.g. a
      // manual completion). Do not present that as a verified passing grade.
      // This affects the timeline wording only, never certification rules.
      const title = score !== null && score < PASSING_SCORE
        ? label + ' completion recorded'
        : 'Passed ' + label;
      const detail = [
        name,
        score === null ? '' : 'Reported score: ' + score + '%',
        'Completion detected by dashboard'
      ].filter(Boolean).join(' · ');
      next.entry = { date: detectedAt, title, detail };
    }

    records.set(key, next);
  }

  for (const exam of sectionExams) {
    const name = String(exam.title || '').replace(/^TEST\s*-\s*/i, '');
    observe(exam, 'Section ' + exam.section + ' Exam', name, Boolean(exam.unitId));
  }
  observe(level1Exam, 'Level 1 Certification', 'Certification exam', level1Exam.found === true);
  observe(level2Exam, 'Level 2 Certification', 'Certification exam', level2Exam.found === true);

  // Retain the original detection entry even if a later sync changes the
  // score or the unit is reset. A refresh/re-pass must not re-date it.
  return Array.from(records.values());
}

function calculateLevel1Readiness(
  state,
  sectionExams
) {
  const certificationPaths =
    (state?.paths || []).filter(
      (path) =>
        path?.type === 'cert'
    );

  /*
   * An employee should normally only
   * have one Path to Certification.
   *
   * If duplicate paths exist, each
   * required video is still counted once.
   */
  const uniqueVideos =
    new Map();

  for (
    const path of
    certificationPaths
  ) {
    for (
      const event of
      path?.events || []
    ) {
      if (
        event?.kind !== 'video'
      ) {
        continue;
      }

      const key =
        event.lwUnitId
          ? `unit:${event.lwUnitId}`
          : `title:${String(
              event.section || ''
            )}:${normalizedCertificationTitle(
              event.title || ''
            )}`;

      const existing =
        uniqueVideos.get(key);

      if (!existing) {
        uniqueVideos.set(
          key,
          event
        );
      } else if (
        event.completed === true &&
        existing.completed !== true
      ) {
        /*
         * If duplicate paths disagree,
         * preserve the completed copy.
         */
        uniqueVideos.set(
          key,
          event
        );
      }
    }
  }

  const certificationVideos =
    Array.from(
      uniqueVideos.values()
    );

  const requiredVideoCount =
    certificationVideos.length;

  const completedVideoCount =
    certificationVideos.filter(
      (event) =>
        event.completed === true
    ).length;

  const requiredSectionExamCount =
    sectionExams.length;

  const passedSectionExamCount =
    sectionExams.filter(
      (exam) =>
        exam.passed === true
    ).length;

  const allVideosComplete =
    requiredVideoCount > 0 &&
    completedVideoCount ===
      requiredVideoCount;

  const allSectionExamsPassed =
    requiredSectionExamCount === 10 &&
    passedSectionExamCount ===
      requiredSectionExamCount;

  return {
    ready:
      allVideosComplete &&
      allSectionExamsPassed,

    allVideosComplete,
    allSectionExamsPassed,

    requiredVideoCount,
    completedVideoCount,

    requiredSectionExamCount,
    passedSectionExamCount,

    remainingVideoCount:
      Math.max(
        0,
        requiredVideoCount -
          completedVideoCount
      ),

    remainingSectionExamCount:
      Math.max(
        0,
        requiredSectionExamCount -
          passedSectionExamCount
      ),

    passingScore:
      PASSING_SCORE
  };
}

async function upsertDailySnapshot({
  managerEmail,
  employeeId,
  activities,
  level1,
  level2
}) {
  /*
   * LearnWorlds time_on_unit is cumulative.
   * Sum video activities only so PDFs, exams,
   * ebooks, and other activity types do not
   * inflate Training Manager study-time trends.
   */
  const videoStudySeconds =
    activities
      .filter(
        (activity) =>
          activity?.type === 'video'
      )
      .reduce(
        (total, activity) =>
          total +
          Math.max(
            0,
            Number(
              activity?.timeSpentSeconds || 0
            )
          ),
        0
      );

  /*
   * Certification metrics are meaningful only
   * when the employee actually has a Path to
   * Certification. requiredVideoCount will be 0
   * when no Certification path exists.
   */
  const hasCertificationPath =
    Number(
      level1?.requiredVideoCount || 0
    ) > 0;

  const certificationVideoComplete =
    hasCertificationPath
      ? Number(
          level1?.completedVideoCount || 0
        )
      : 0;

  const certificationVideoTotal =
    hasCertificationPath
      ? Number(
          level1?.requiredVideoCount || 0
        )
      : 0;

  const sectionExamsPassed =
    hasCertificationPath
      ? Number(
          level1?.passedSectionExamCount || 0
        )
      : 0;

  const sectionExamsTotal =
    hasCertificationPath
      ? Number(
          level1?.requiredSectionExamCount || 0
        )
      : 0;

  const totalRequirements =
    certificationVideoTotal +
    sectionExamsTotal;

  const completedRequirements =
    certificationVideoComplete +
    sectionExamsPassed;

  const certificationPercent =
    totalRequirements > 0
      ? Number(
          (
            (completedRequirements /
              totalRequirements) *
            100
          ).toFixed(2)
        )
      : 0;

  await db.query(
    `
      INSERT INTO training_manager_snapshots (
        manager_email,
        employee_lw_id,
        snapshot_date,
        video_study_seconds,
        certification_video_complete,
        certification_video_total,
        section_exams_passed,
        section_exams_total,
        certification_percent,
        level1_passed,
        level2_passed,
        captured_at
      )
      VALUES (
        $1,
        $2,
        CURRENT_DATE,
        $3,
        $4,
        $5,
        $6,
        $7,
        $8,
        $9,
        $10,
        NOW()
      )
      ON CONFLICT (
        manager_email,
        employee_lw_id,
        snapshot_date
      )
      DO UPDATE SET
        video_study_seconds =
          EXCLUDED.video_study_seconds,
        certification_video_complete =
          EXCLUDED.certification_video_complete,
        certification_video_total =
          EXCLUDED.certification_video_total,
        section_exams_passed =
          EXCLUDED.section_exams_passed,
        section_exams_total =
          EXCLUDED.section_exams_total,
        certification_percent =
          EXCLUDED.certification_percent,
        level1_passed =
          EXCLUDED.level1_passed,
        level2_passed =
          EXCLUDED.level2_passed,
        captured_at = NOW()
    `,
    [
      managerEmail,
      employeeId,
      Math.round(videoStudySeconds),
      certificationVideoComplete,
      certificationVideoTotal,
      sectionExamsPassed,
      sectionExamsTotal,
      certificationPercent,
      level1?.passed === true,
      level2?.passed === true
    ]
  );

  return {
    videoStudySeconds:
      Math.round(videoStudySeconds),
    certificationVideoComplete,
    certificationVideoTotal,
    sectionExamsPassed,
    sectionExamsTotal,
    certificationPercent,
    level1Passed:
      level1?.passed === true,
    level2Passed:
      level2?.passed === true
  };
}

export async function POST(request) {
  try {
    /*
     * Read the request body first because an
     * automated daily snapshot run supplies the
     * manager email along with the employee ID.
     */
    const body =
      await request.json();

    /*
     * ----------------------------
     * AUTHENTICATION
     * ----------------------------
     *
     * Normal dashboard requests continue to use
     * Auth0 exactly as before.
     *
     * The automated Render Cron Job may instead
     * authenticate with a private server secret.
     */
    const authorization =
      request.headers.get(
        'authorization'
      ) || '';

    const cronSecret =
      process.env
        .TRAINING_SNAPSHOT_CRON_SECRET ||
      '';

    const isCronRequest =
      Boolean(cronSecret) &&
      authorization ===
        `Bearer ${cronSecret}`;

    let managerEmail = null;

    if (isCronRequest) {
      managerEmail =
        String(
          body?.managerEmail || ''
        )
          .trim()
          .toLowerCase();
    } else {
      managerEmail =
        await getAuthenticatedManager();
    }

    if (!managerEmail) {
      return NextResponse.json(
        {
          error:
            'Not authenticated'
        },
        {
          status: 401
        }
      );
    }

    const employeeId =
      String(
        body?.employeeId || ''
      ).trim();

    if (!employeeId) {
      return NextResponse.json(
        {
          error:
            'employeeId is required'
        },
        {
          status: 400
        }
      );
    }

    const stateResult =
      await db.query(
        `
          SELECT state
          FROM training_manager_state
          WHERE manager_email = $1
            AND employee_lw_id = $2
          LIMIT 1
        `,
        [
          managerEmail,
          employeeId
        ]
      );

    if (
      stateResult.rows.length === 0
    ) {
      return NextResponse.json(
        {
          error:
            'Training Manager state not found for employee'
        },
        {
          status: 404
        }
      );
    }

    const state =
      stateResult.rows[0].state ||
      {};

    const courses =
      await fetchAllProgress(
        employeeId
      );

    let changed = false;

    /*
     * HISTORICAL SALES FIX ENROLLMENT DATE
     * ------------------------------------
     * For employees who do not yet have a Path to Certification,
     * use the created timestamp from their enrollment in the
     * Foundations course as the recommended Certification start date.
     *
     * Once found, save it into Training Manager state so future
     * dashboard loads do not need another LearnWorlds course lookup.
     */
    const hasCertificationPath =
      Array.isArray(state?.paths) &&
      state.paths.some(
        (path) => path?.type === 'cert'
      );

    const existingSalesFixEnrollmentDate =
      String(
        state?.salesFixEnrollmentDate || ''
      ).trim();

    const lastEnrollmentLookupMs =
      state?.salesFixEnrollmentLookupCheckedAt
        ? Date.parse(
            state.salesFixEnrollmentLookupCheckedAt
          )
        : NaN;

    const enrollmentLookupIsFresh =
      Number.isFinite(lastEnrollmentLookupMs) &&
      Date.now() - lastEnrollmentLookupMs <
        24 * 60 * 60 * 1000;

    if (
      !hasCertificationPath &&
      !existingSalesFixEnrollmentDate &&
      !enrollmentLookupIsFresh
    ) {
      try {
        const userCoursesPayload =
          await fetchUserCourses(
            employeeId
          );

        const userCourseRecords =
          Array.isArray(userCoursesPayload?.data)
            ? userCoursesPayload.data
            : Array.isArray(
                userCoursesPayload?.data?.courses
              )
              ? userCoursesPayload.data.courses
              : Array.isArray(
                  userCoursesPayload?.courses
                )
                ? userCoursesPayload.courses
                : [];

        const foundationsEnrollment =
          userCourseRecords.find((record) => {
            const possibleCourseId =
              record?.course_id ||
              record?.courseId ||
              record?.id ||
              record?.course?.id ||
              '';

            return (
              String(possibleCourseId) ===
              'foundations'
            );
          }) || null;

        const createdTimestamp =
          Number(
            foundationsEnrollment?.created
          );

        if (
          Number.isFinite(createdTimestamp) &&
          createdTimestamp > 0
        ) {
          const createdDate =
            new Date(
              createdTimestamp * 1000
            );

          if (!Number.isNaN(createdDate.getTime())) {
            state.salesFixEnrollmentDate =
              createdDate
                .toISOString()
                .slice(0, 10);

            state.salesFixEnrollmentCreatedAt =
              createdDate.toISOString();

            state.salesFixEnrollmentSource =
              'foundations_course_enrollment';

            changed = true;
          }
        }

        state.salesFixEnrollmentLookupCheckedAt =
          new Date().toISOString();

        state.salesFixEnrollmentFound =
          Boolean(
            state.salesFixEnrollmentDate
          );

        changed = true;
      } catch (enrollmentError) {
        /*
         * A recommended historical start date is helpful, but
         * failure to retrieve it should not block the normal
         * training-progress sync.
         */
        console.error(
          'Sales Fix enrollment lookup failed:',
          enrollmentError
        );
      }
    }

    const activities =
      flattenActivities(
        courses
      );

    const byUnitId =
      new Map(
        activities
          .filter(
            (activity) =>
              activity.unitId
          )
          .map(
            (activity) => [
              String(
                activity.unitId
              ),
              activity
            ]
          )
      );

    let matchedVideos = 0;
    let newlyMapped = 0;
    let newlyCompleted = 0;

    /*
     * ----------------------------
     * VIDEO COMPLETION SYNC
     * ----------------------------
     */
    for (
      const path of
      state?.paths || []
    ) {
      const initialBaseline = path.initialProgressBaselinePending === true;
      for (
        const event of
        path?.events || []
      ) {
        if (
          event?.kind !== 'video'
        ) {
          continue;
        }

        let activity = null;

        if (event.lwUnitId) {
          activity =
            byUnitId.get(
              String(
                event.lwUnitId
              )
            ) || null;
        }

        /*
         * Newly-created Certification
         * paths may not yet have IDs.
         */
        if (
          !activity &&
          path?.type === 'cert'
        ) {
          activity =
            findCertificationActivity(
              path,
              event,
              activities
            );

          if (
            activity &&
            (
              !event.lwUnitId ||
              !event.lwCourseId
            )
          ) {
            event.lwCourseId =
              activity.courseId;

            event.lwUnitId =
              activity.unitId;

            changed = true;
            newlyMapped += 1;
          }
        }

        if (!activity) {
          continue;
        }

        matchedVideos += 1;

/*
 * ----------------------------
 * VIDEO STUDY TIME
 * ----------------------------
 *
 * LearnWorlds time_on_unit is cumulative
 * study time for this specific activity.
 *
 * For video activities, this represents
 * accumulated video playback time and can
 * continue increasing after the video has
 * already been completed.
 *
 * Update this on EVERY sync, not only when
 * completion status changes.
 */
const syncedStudyTime =
  Number(
    activity.timeSpentSeconds || 0
  );

const savedStudyTime =
  Number(
    event.lwTimeSpentSeconds || 0
  );

if (
  syncedStudyTime !==
  savedStudyTime
) {
  event.lwTimeSpentSeconds =
    syncedStudyTime;

  event.lwDurationSeconds =
    activity.durationSeconds;

  event.lwProgress =
    activity.progress;

  event.lwStudyTimeLastSyncedAt =
    new Date().toISOString();

  changed = true;
}

/*
 * ----------------------------
 * VIDEO COMPLETION
 * ----------------------------
 */
if (
  activity.completed === true &&
  event.completed !== true
) {
          event.completed = true;
          if (initialBaseline) event.lwHistoricalAtPathStart = true;

          event.lwCompleted = true;

          event.lwProgress =
            activity.progress;

          event.lwTimeSpentSeconds =
            activity.timeSpentSeconds;

          event.lwDurationSeconds =
            activity.durationSeconds;

          event.lwLastSyncedAt =
            new Date().toISOString();

          if (
            !event.lwCompletionDetectedAt
          ) {
            event.lwCompletionDetectedAt =
              new Date().toISOString();
          }

          changed = true;
          newlyCompleted += 1;
        }
      }
      if (initialBaseline) {
        path.initialProgressBaselinePending = false;
        path.initialProgressBaselineAt = new Date().toISOString();
        changed = true;
      }
    }

    /*
     * ----------------------------
     * SECTION EXAMS
     * ----------------------------
     */
    const sectionExams =
      buildSectionExamState(
        activities
      );

    /*
     * ----------------------------
     * LEVEL 1 READINESS
     * ----------------------------
     */
    const level1Readiness =
      calculateLevel1Readiness(
        state,
        sectionExams
      );

    /*
     * ----------------------------
     * CERTIFICATION EXAMS
     * ----------------------------
     */
    const level1Exam =
      buildCertificationExamState(
        CERTIFICATION_EXAMS.level1,
        activities
      );

    const level2Exam =
      buildCertificationExamState(
        CERTIFICATION_EXAMS.level2,
        activities
      );

    /*
     * Build the complete Certification
     * state without timestamps so normal
     * background checks do not cause
     * unnecessary visual refreshes.
     */
    const nextCertification = {
      ...(state.certification || {}),

      sectionExams,

      level1: {
        ...level1Readiness,

        passed:
          level1Exam.passed === true,

        exam:
          level1Exam
      },

      level2: {
        /*
         * Level 2 becomes available only
         * after Level 1 has actually passed.
         */
        available:
          level1Exam.passed === true,

        passed:
          level2Exam.passed === true,

        exam:
          level2Exam
      }
    };

    const previousCertification =
      JSON.stringify(
        state.certification || {}
      );

    const nextCertificationString =
      JSON.stringify(
        nextCertification
      );

    if (
      previousCertification !==
      nextCertificationString
    ) {
      changed = true;
    }

    state.certification =
      nextCertification;

    const previousExamActivity = Array.isArray(state.lwExamActivityV60)
      ? state.lwExamActivityV60
      : [];
    const nextExamActivity = updateExamActivityV60(
      previousExamActivity,
      sectionExams,
      level1Exam,
      level2Exam,
      new Date().toISOString()
    );
    if (JSON.stringify(previousExamActivity) !== JSON.stringify(nextExamActivity)) {
      state.lwExamActivityV60 = nextExamActivity;
      changed = true;
    }

    const lastEventCheck = Date.parse(state.lwEventsLastCheckedAt || '');
    if (!Number.isFinite(lastEventCheck) || Date.now() - lastEventCheck > 15 * 60 * 1000) {
      try {
        const recentEvents = await fetchRecentEventLogs(employeeId);
        const previous = Array.isArray(state.lwRecentEvents) ? state.lwRecentEvents : [];
        const merged = new Map(previous.map(item => [item.id, item]));
        for (const item of recentEvents) merged.set(item.id, item);
        const next = Array.from(merged.values())
          .sort((a, b) => String(b.date).localeCompare(String(a.date)))
          .slice(0, 100);
        if (JSON.stringify(previous) !== JSON.stringify(next)) {
          state.lwRecentEvents = next;
          changed = true;
        }
        state.lwEventsLastCheckedAt = new Date().toISOString();
        changed = true;
      } catch (eventError) {
        console.error('Recent event logs sync failed:', eventError);
      }
    }

    const checkedAt =
      new Date().toISOString();

    /*
     * This timestamp is informational
     * only and is NOT used when deciding
     * whether the visible certification
     * state changed.
     */
    state.trainingActivityLastCheckedAt =
      checkedAt;

    /*
     * ----------------------------
     * DAILY REPORTING SNAPSHOT
     * ----------------------------
     *
     * One row per employee per day. Repeated
     * syncs today update the same row because
     * training_manager_snapshots has a unique
     * employee/date constraint.
     */
    let snapshot = null;
    let snapshotSaved = false;

    try {
      snapshot =
        await upsertDailySnapshot({
          managerEmail,
          employeeId,
          activities,
          level1:
            nextCertification.level1,
          level2:
            nextCertification.level2
        });

      snapshotSaved = true;
    } catch (snapshotError) {
      /*
       * Snapshot history should not prevent a
       * normal Training Manager progress sync
       * from succeeding. Log the problem and
       * expose snapshotSaved=false for testing.
       */
      console.error(
        'Training snapshot upsert failed:',
        snapshotError
      );
    }

    /*
     * ----------------------------
     * SAVE UPDATED STATE
     * ----------------------------
     */
    if (changed) {
      const updateResult =
        await db.query(
          `
            UPDATE training_manager_state

            SET
              state = $1::jsonb,
              updated_at = NOW()

            WHERE
              manager_email = $2
              AND employee_lw_id = $3

            RETURNING
              state,
              updated_at
          `,
          [
            JSON.stringify(state),
            managerEmail,
            employeeId
          ]
        );

      return NextResponse.json({
        success: true,
        changed: true,

        matchedVideos,
        newlyMapped,
        newlyCompleted,

        sectionExams,

        level1:
          nextCertification.level1,

        level2:
          nextCertification.level2,

        checkedAt,

        snapshotSaved,
        snapshot,

        state:
          updateResult.rows[0]
            .state,

        updatedAt:
          updateResult.rows[0]
            .updated_at
      });
    }

    return NextResponse.json({
      success: true,
      changed: false,

      matchedVideos,
      newlyMapped: 0,
      newlyCompleted: 0,

      sectionExams,

      level1:
        nextCertification.level1,

      level2:
        nextCertification.level2,

      checkedAt,

      snapshotSaved,
      snapshot,

      state
    });
  } catch (error) {
    console.error(
      'Server-side training activity sync failed:',
      error
    );

    return NextResponse.json(
      {
        success: false,

        error:
          'Unable to sync training activity',

        message:
          error.message,

        details:
          error.details || null
      },
      {
        status:
          error.status || 500
      }
    );
  }
}
