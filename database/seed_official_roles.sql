-- ==============================================================================
-- CIVICCONNECT 2.0 - OFFICIAL COUNCILLOR & CDO ROLE ASSIGNMENT SCRIPT
-- Run in Supabase Dashboard -> SQL Editor AFTER the user signs up via /register.
-- Keeps self-signup locked to 'citizen' while promoting verified officials.
-- ==============================================================================

-- Ward 12 Councillor
UPDATE public.profiles
SET role = 'councillor',
    ward_number = '12'
WHERE LOWER(email) = LOWER('abhishekpatilpolicepatil678@gmail.com');

-- Concerned Department Officer (CDO / Admin)
UPDATE public.profiles
SET role = 'admin'
WHERE LOWER(email) = LOWER('pradhyumnsu@gmail.com');
