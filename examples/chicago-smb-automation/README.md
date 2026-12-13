# Chicago SMB Dispatch & Intake Automation (`company.yaml`)

An open-source Mini-Company built on **Company in a Box** that works backwards from local SMB populations in Chicago (or any city via `--localize`), audits public quote/dispatch bottlenecks into a 4-slide brief, and books walkthrough calls on your calendar.

## Fork & Localize for Any City

```sh
# Run for Chicago as-is
npm run pivot -- company fork chicago-smb-automation

# Fork for Dallas, Miami, London, or Toronto in one command
npm run pivot -- company fork chicago-smb-automation --localize "Dallas-Fort Worth Commercial HVAC"
```
