# Staff license courses

The staff cards in FE v2 offer the next license to the club owner. Courses use the cumulative `server_timeline.world_day` and continue across seasons. Staff remain available for their normal duties during a course. The fee is charged in CASH when starting the course and recorded in the club ledger.

| Upgrade | Game days | Key attribute gain | Other attribute gain | CASH |
| --- | ---: | ---: | ---: | ---: |
| E → D | 2 | +4 | +3 | 50,000 |
| D → C | 3 | +5 | +4 | 100,000 |
| C → B | 5 | +6 | +5 | 200,000 |
| B → A | 8 | +7 | +6 | 400,000 |
| A → PRO | 12 | +8 | +7 | 800,000 |

Gains are limited by the staff member's potential and the remaining room below it. OVR increases by the rounded weighted average of actual gains, with a minimum of one when any attribute improves. Existing values above potential are preserved. Staff already at potential can still earn the next license. Attribute weights and key attributes come from `staff_role_attributes`, with defaults if no configuration exists.

The owner can read `GET /api/v1/clubs/:clubId/staff-license-courses` and start a course with `POST /api/v1/clubs/:clubId/staff-license-courses/:staffId/start`. Completed courses are processed on game-day advancement and when the owner opens the staff screen. A course is cancelled if the staff member leaves the club or their license changes before completion.

## Database setup

For an existing database, create only the `staff_license_courses` table using its `CREATE TABLE` block in `../qkaito_football_champion_schema.sql`. The full schema file contains `DROP TABLE` statements and must not be run against a database with data. Run `npm run prisma:generate` after updating the Prisma schema.

Run `npm run test:staff-licenses` for the backend tests and `npm run build` in `footballChampion_FEv2` for the frontend build.
