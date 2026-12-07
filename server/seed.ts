import type { Db } from "./db.ts";

/**
 * SYNTHETIC demo data. Every person, plan and member number below is invented.
 * Weekly hours are in each provider's own time zone; Phoenix has no DST, the rest do.
 */
export async function seed(db: Db) {
  await db.exec(`
insert into payer (id, name) values
  ('harbor', 'Harbor Health Plan'),
  ('sierra', 'Sierra Mutual'),
  ('coast',  'Coastline Care');

insert into provider (id, name, credential, timezone, treats_children, accepts_self_pay, active) values
  ('pr-okafor',  'Dr. Ada Okafor',     'MD',   'America/Los_Angeles', false, true,  true),
  ('pr-lindqvist','Dr. Erik Lindqvist', 'DO',   'America/Denver',      true,  true,  true),
  ('pr-reyes',   'Dr. Marisol Reyes',  'MD',   'America/Chicago',     true,  false, true),
  ('pr-chen',    'Dr. Wei Chen',       'PMHNP','America/New_York',    false, true,  true),
  ('pr-haddad',  'Dr. Leila Haddad',   'MD',   'America/Phoenix',     false, true,  true),
  ('pr-novak',   'Dr. Tomas Novak',    'MD',   'America/Los_Angeles', true,  true,  false),
  ('pr-ito',     'Dr. Kenji Ito',      'PMHNP','America/Los_Angeles', false, true,  true);

insert into provider_license (provider_id, state, expires_on) values
  ('pr-okafor', 'CA', '2028-06-30'), ('pr-okafor', 'AZ', '2027-09-30'),
  ('pr-lindqvist', 'CA', '2027-12-31'), ('pr-lindqvist', 'TX', '2027-12-31'), ('pr-lindqvist', 'CO', '2027-12-31'),
  ('pr-reyes', 'TX', '2028-03-31'), ('pr-reyes', 'CA', '2028-03-31'),
  ('pr-chen', 'NY', '2027-05-31'), ('pr-chen', 'CA', '2026-12-18'),
  ('pr-haddad', 'AZ', '2028-01-31'), ('pr-haddad', 'CA', '2028-01-31'),
  ('pr-novak', 'CA', '2028-01-31'),
  ('pr-ito', 'NV', '2028-01-31');

insert into provider_network (provider_id, payer_id) values
  ('pr-okafor', 'harbor'), ('pr-okafor', 'coast'),
  ('pr-lindqvist', 'harbor'), ('pr-lindqvist', 'sierra'),
  ('pr-reyes', 'sierra'), ('pr-reyes', 'harbor'),
  ('pr-chen', 'harbor'),
  ('pr-haddad', 'coast'),
  ('pr-novak', 'harbor');

-- Mon-Fri for most; Okafor also Saturday mornings; Chen works evenings Eastern.
insert into availability (provider_id, weekday, start_minute, end_minute)
select 'pr-okafor', d, 9*60, 13*60 from generate_series(1, 5) d
union all select 'pr-okafor', 6, 9*60, 12*60
union all select 'pr-lindqvist', d, 8*60, 12*60 from generate_series(1, 4) d
union all select 'pr-reyes', d, 13*60, 17*60 from generate_series(1, 5) d
union all select 'pr-chen', d, 17*60, 21*60 from generate_series(2, 5) d
union all select 'pr-haddad', d, 7*60, 11*60 from generate_series(1, 5) d
union all select 'pr-novak', d, 9*60, 17*60 from generate_series(1, 5) d
union all select 'pr-ito', d, 9*60, 17*60 from generate_series(1, 5) d;

insert into patient (id, name, date_of_birth, state, timezone, payer_id, member_id) values
  ('pt-maya',  'Maya Torres',   '1991-04-12', 'CA', 'America/Los_Angeles', 'harbor', 'HHP-4471902'),
  ('pt-jordan','Jordan Blake',  '2009-01-20', 'TX', 'America/Chicago',     'sierra', 'SM-88310'),
  ('pt-sam',   'Sam Okonkwo',   '1985-09-03', 'AZ', 'America/Phoenix',     null,     null),
  ('pt-riley', 'Riley Park',    '2008-12-20', 'CA', 'America/Los_Angeles', 'harbor', 'HHP-5520318');

insert into app_user (id, display_name, role, patient_id, provider_id) values
  ('u-maya',   'Maya Torres (patient)',        'PATIENT',     'pt-maya',   null),
  ('u-jordan', 'Jordan Blake (patient)',       'PATIENT',     'pt-jordan', null),
  ('u-sam',    'Sam Okonkwo (patient)',        'PATIENT',     'pt-sam',    null),
  ('u-riley',  'Riley Park (patient)',         'PATIENT',     'pt-riley',  null),
  ('u-okafor', 'Dr. Ada Okafor (provider)',    'PROVIDER',    null, 'pr-okafor'),
  ('u-reyes',  'Dr. Marisol Reyes (provider)', 'PROVIDER',    null, 'pr-reyes'),
  ('u-casey',  'Casey Nguyen (care coordinator)', 'COORDINATOR', null, null);
`);
}
