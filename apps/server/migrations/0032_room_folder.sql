-- The name of a group's folder on its employees' computers (P3): Link makes groups\<folder> under its workspace root
-- and runs the group's tasks there. Fixed when the group is made, so renaming a group never moves its folder.
ALTER TABLE rooms ADD COLUMN IF NOT EXISTS folder text;
