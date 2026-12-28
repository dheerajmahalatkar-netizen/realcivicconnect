-- ==============================================================================
-- CIVICCONNECT 2.0 - OFFICIAL COUNCILLOR & CDO ROLE ASSIGNMENT SCRIPT
-- Run in Supabase Dashboard -> SQL Editor AFTER the user signs up via /register.
-- Keeps self-signup locked to 'citizen' while promoting verified officials.
-- ==============================================================================

-- Example 1: Promote a registered Ward 12 Councillor
UPDATE public.profiles
SET role = 'councillor',
    ward_number = '12'
WHERE LOWER(email) = LOWER('councillor.ward12@shivamoggacity.gov.in');

-- Example 2: Promote a registered Concerned Department Officer (CDO / Admin)
UPDATE public.profiles
SET role = 'admin'
WHERE LOWER(email) = LOWER('cdo@shivamoggacity.gov.in');
